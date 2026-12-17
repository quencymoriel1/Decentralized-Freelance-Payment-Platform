#!/usr/bin/env node
/**
 * Documentation drift guard (issue #551).
 *
 * Compares the contract event catalogue in docs/EVENTS.md with the actual
 * `#[contractevent]` structs in the Soroban contracts, the backend event
 * decoder / indexer mappings, and the contract test counts in README.md.
 * Run with `node scripts/check_docs.mjs`. Exit code 0 = in sync, 1 = drift.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function toSnakeCase(name) {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
}

function stripBlockComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "");
}

function stripLineComments(source) {
  return source.replace(/\/\/[^\n]*/g, "");
}

/** Parse every `#[contractevent]` struct from a contract lib.rs source file. */
export function parseRustEvents(source) {
  const clean = stripBlockComments(source);
  const events = [];
  const marker = /#\[contractevent\]/g;
  let match;
  while ((match = marker.exec(clean)) !== null) {
    const rest = clean.slice(match.index);
    const structMatch = rest.match(/pub\s+struct\s+([A-Za-z0-9_]+)\s*\{([\s\S]*?)\n\}/);
    if (!structMatch) continue;
    const structName = structMatch[1];
    const body = structMatch[2];
    const rawLines = body.split(/\r?\n/);
    let pendingTopic = false;
    const fields = [];
    let topic = null;
    for (const rawLine of rawLines) {
      const line = stripLineComments(rawLine).trim();
      if (!line) continue;
      if (line === "#[topic]") {
        pendingTopic = true;
        continue;
      }
      const fieldMatch = line.match(/^pub\s+([A-Za-z0-9_]+)\s*:\s*([^,]+),?$/);
      if (!fieldMatch) continue;
      const name = fieldMatch[1];
      const type = fieldMatch[2].trim();
      if (pendingTopic) {
        topic = { name, type };
        pendingTopic = false;
      } else {
        fields.push({ name, type });
      }
    }
    events.push({ structName, name: toSnakeCase(structName), topic, fields });
  }
  return events;
}

function splitTableRow(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) return null;
  return trimmed
    .slice(1, -1)
    .split("|")
    .map((cell) => cell.trim());
}

function parseFieldList(cell) {
  const fields = [];
  const re = /`([a-z0-9_]+)\s*:\s*([^`]+)`/g;
  let match;
  while ((match = re.exec(cell)) !== null) {
    fields.push({ name: match[1], type: match[2].trim() });
  }
  return fields;
}

/** Parse the three event tables in docs/EVENTS.md. */
export function parseDocsEvents(docSource) {
  const sections = {
    escrow: "## Escrow — `contracts/escrow`",
    dispute: "## Dispute — `contracts/dispute`",
    reputation: "## Reputation — `contracts/reputation`",
  };
  const result = {};
  for (const [key, heading] of Object.entries(sections)) {
    const start = docSource.indexOf(heading);
    if (start === -1) {
      result[key] = null;
      continue;
    }
    const rest = docSource.slice(start + heading.length);
    const nextHeading = rest.search(/\n## /);
    const body = nextHeading === -1 ? rest : rest.slice(0, nextHeading);
    const rows = [];
    for (const line of body.split(/\r?\n/)) {
      const cells = splitTableRow(line);
      if (!cells || cells.length < 4) continue;
      if (!/^`[A-Za-z0-9_]+`$/.test(cells[0])) continue;
      if (cells[0] === "`Rust type`") continue;
      const rustType = cells[0].slice(1, -1);
      const eventName = cells[1].replace(/`/g, "").trim();
      const topicFields = parseFieldList(cells[2]);
      const dataFields = parseFieldList(cells[3]);
      rows.push({
        rustType,
        name: eventName,
        topic: topicFields.length === 1 ? topicFields[0] : topicFields,
        fields: dataFields,
      });
    }
    result[key] = rows;
  }
  return result;
}

function parseKnownEvents(source) {
  const match = source.match(/export const KNOWN_EVENTS = new Set\(\[([\s\S]*?)\]\);/);
  if (!match) return null;
  const names = [...match[1].matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]);
  return names;
}

function parseEventTopicFields(source) {
  const match = source.match(/export const EVENT_TOPIC_FIELDS: Record<string, string\[\]> = \{([\s\S]*?)\n\};/);
  if (!match) return null;
  const mapping = {};
  const re = /^\s*([a-z0-9_]+):\s*\[([^\]]*)\],?/gm;
  let m;
  while ((m = re.exec(match[1])) !== null) {
    mapping[m[1]] = [...m[2].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  }
  return mapping;
}

function countTests(source) {
  const clean = stripBlockComments(source);
  const re = /^[ \t]*#\[test\]/gm;
  let count = 0;
  while (re.exec(clean) !== null) count += 1;
  return count;
}

function compareFieldLists(label, expected, actual, errors) {
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    errors.push(
      `${label}: fields mismatch (expected ${JSON.stringify(expected)}, docs ${JSON.stringify(actual)})`,
    );
  }
}

export function checkDocs(root = ROOT) {
  const errors = [];
  const read = (rel) => readFileSync(path.join(root, rel), "utf8");

  const contracts = ["escrow", "dispute", "reputation"];
  const rustEvents = {};
  for (const contract of contracts) {
    rustEvents[contract] = parseRustEvents(read(`contracts/${contract}/src/lib.rs`));
  }
  const allRust = contracts.flatMap((contract) =>
    rustEvents[contract].map((event) => ({ ...event, contract })),
  );
  const docsSource = read("docs/EVENTS.md");
  const docsEvents = parseDocsEvents(docsSource);

  for (const contract of contracts) {
    const docsRows = docsEvents[contract];
    if (!docsRows) {
      errors.push(`docs/EVENTS.md: missing event table for contracts/${contract}`);
      continue;
    }
    const rust = rustEvents[contract];
    const docsByName = new Map(docsRows.map((row) => [row.name, row]));
    const rustByName = new Map(rust.map((row) => [row.name, row]));
    for (const event of rust) {
      const doc = docsByName.get(event.name);
      if (!doc) {
        errors.push(`docs/EVENTS.md (${contract}): missing event \`${event.name}\` (\`${event.structName}\`)`);
        continue;
      }
      if (doc.rustType !== event.structName) {
        errors.push(`docs/EVENTS.md (${contract}): ${event.name} rust type documented as ${doc.rustType}, source is ${event.structName}`);
      }
      if (!event.topic) {
        errors.push(`contracts/${contract}: ${event.structName} has no #[topic] field`);
      } else {
        compareFieldLists(`docs/EVENTS.md (${contract}) ${event.name} topic`, [event.topic], Array.isArray(doc.topic) ? doc.topic : [doc.topic], errors);
      }
      compareFieldLists(`docs/EVENTS.md (${contract}) ${event.name} data`, event.fields, doc.fields, errors);
    }
    for (const row of docsRows) {
      if (!rustByName.has(row.name)) {
        errors.push(`docs/EVENTS.md (${contract}): documents unknown event \`${row.name}\``);
      }
    }
  }

  // Backend decoder list must exactly cover the union of source events.
  const expectedNames = [...new Set(allRust.map((event) => event.name))].sort();
  const knownNames = parseKnownEvents(read("backend/src/lib/events.ts"));
  if (!knownNames) {
    errors.push("backend/src/lib/events.ts: could not find KNOWN_EVENTS");
  } else {
    const duplicates = knownNames.filter((name, index) => knownNames.indexOf(name) !== index);
    for (const duplicate of new Set(duplicates)) {
      errors.push(`backend/src/lib/events.ts: duplicate KNOWN_EVENTS entry \`${duplicate}\``);
    }
    const known = [...new Set(knownNames)].sort();
    for (const name of expectedNames) {
      if (!known.includes(name)) errors.push(`backend/src/lib/events.ts: KNOWN_EVENTS missing \`${name}\``);
    }
    for (const name of known) {
      if (!expectedNames.includes(name)) errors.push(`backend/src/lib/events.ts: KNOWN_EVENTS has stale \`${name}\``);
    }
  }

  // Indexer topic mapping must agree with the Rust #[topic] field for every
  // event that carries it in topic[1]. `created` and `funded` are the documented
  // exception: their topic is the client address and escrow_id lives in data.
  const topicMapping = parseEventTopicFields(read("backend/src/indexer.ts"));
  if (!topicMapping) {
    errors.push("backend/src/indexer.ts: could not find EVENT_TOPIC_FIELDS");
  } else {
    for (const event of allRust) {
      const documentedException = event.name === "created" || event.name === "funded";
      const mapped = topicMapping[event.name];
      if (documentedException) {
        if (mapped !== undefined) {
          errors.push(`backend/src/indexer.ts: EVENT_TOPIC_FIELDS should not map ${event.name} (its topic is ${event.topic?.name}, escrow_id is data)`);
        }
        continue;
      }
      if (!mapped) {
        errors.push(`backend/src/indexer.ts: EVENT_TOPIC_FIELDS missing \`${event.name}\` (topic ${event.topic?.name})`);
        continue;
      }
      if (event.topic && JSON.stringify(mapped) !== JSON.stringify([event.topic.name])) {
        errors.push(
          `backend/src/indexer.ts: EVENT_TOPIC_FIELDS.${event.name} = ${JSON.stringify(mapped)}, source topic is ${event.topic.name}`,
        );
      }
    }
    const sourceNames = new Set(allRust.map((event) => event.name));
    for (const key of Object.keys(topicMapping)) {
      if (!sourceNames.has(key)) {
        errors.push(`backend/src/indexer.ts: EVENT_TOPIC_FIELDS has stale entry \`${key}\``);
      }
    }
  }

  // README contract test counts must match the actual #[test] inventory.
  const counts = {
    escrow: countTests(read("contracts/escrow/src/test.rs")),
    dispute: countTests(read("contracts/dispute/src/test.rs")),
    reputation: countTests(read("contracts/reputation/src/test.rs")),
    integration: countTests(read("contracts/dispute/tests/full_flow.rs")),
  };
  counts.unit = counts.escrow + counts.dispute + counts.reputation;
  counts.total = counts.unit + counts.integration;

  const readme = read("README.md");
  const tableLine = readme
    .split(/\r?\n/)
    .find((line) => /^\|\s*Contract tests\s*\|/.test(line));
  if (!tableLine) {
    errors.push("README.md: missing `Contract tests` status row");
  } else {
    const total = tableLine.match(/(\d+)\s+tests:/);
    const unit = tableLine.match(/(\d+)\s+unit tests/);
    const escrow = tableLine.match(/escrow\s+(\d+)/);
    const dispute = tableLine.match(/dispute\s+(\d+)/);
    const reputation = tableLine.match(/reputation\s+(\d+)/);
    const integration = tableLine.match(/plus\s+(\d+)\s+end-to-end tests/);
    const checks = [
      ["total", total?.[1], counts.total],
      ["unit", unit?.[1], counts.unit],
      ["escrow", escrow?.[1], counts.escrow],
      ["dispute", dispute?.[1], counts.dispute],
      ["reputation", reputation?.[1], counts.reputation],
      ["end-to-end", integration?.[1], counts.integration],
    ];
    for (const [label, reported, actual] of checks) {
      if (reported === undefined) {
        errors.push(`README.md: Contract tests row missing ${label} count`);
      } else if (Number(reported) !== actual) {
        errors.push(`README.md: Contract tests ${label} count is ${reported}, source has ${actual}`);
      }
    }
  }

  const testingMatch = readme.match(/# Contracts — (\d+) tests \((\d+) unit \+ (\d+) integration\)/);
  if (!testingMatch) {
    errors.push("README.md: Testing section missing `# Contracts — N tests (U unit + I integration)` line");
  } else {
    const [, total, unit, integration] = testingMatch;
    if (Number(total) !== counts.total) errors.push(`README.md: Testing section total contract tests is ${total}, source has ${counts.total}`);
    if (Number(unit) !== counts.unit) errors.push(`README.md: Testing section unit tests is ${unit}, source has ${counts.unit}`);
    if (Number(integration) !== counts.integration) errors.push(`README.md: Testing section integration tests is ${integration}, source has ${counts.integration}`);
  }

  return { errors, counts, events: allRust };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const { errors, counts, events } = checkDocs();
  if (errors.length > 0) {
    console.error(`Documentation drift detected (${errors.length} issue${errors.length === 1 ? "" : "s"}):`);
    for (const error of errors) console.error(`  - ${error}`);
    process.exit(1);
  }
  console.log(
    `Docs in sync: ${events.length} contract events (${new Set(events.map((e) => e.name)).size} unique), ` +
      `${counts.total} contract tests (${counts.unit} unit + ${counts.integration} integration).`,
  );
}
