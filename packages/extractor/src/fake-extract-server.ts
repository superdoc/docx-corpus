import { existsSync, readFileSync, writeFileSync } from "node:fs";

const out = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);

if (process.argv[2] === "die-on-start") process.exit(1);
if (process.argv[2] === "hang-on-start") {
  const pidFile = process.argv[3];
  if (pidFile === undefined) throw new Error("hang-on-start needs a pid file path");
  writeFileSync(pidFile, String(process.pid));
  out({ ready: true });
  setInterval(() => {}, 1_000);
  await new Promise(() => {});
}

out({ ready: true });
if (process.argv[2] === "nameless") out({ initialized: true, extractor: "" });
else out({ initialized: true, extractor: "fake/1" });

for await (const line of console) {
  const path = line.trim();
  if (!path) continue;
  const [behavior, arg] = readFileSync(path, "utf8").split(":");

  if (behavior === "crash-once") {
    if (arg === undefined) throw new Error("crash-once needs a marker file path");
    if (!existsSync(arg)) {
      writeFileSync(arg, "");
      process.exit(1);
    }
  }
  if (behavior === "crash") process.exit(1);
  if (behavior === "hang") await new Promise(() => {});
  if (behavior === "malformed") {
    process.stdout.write("Some library printed this to stdout\n");
    continue;
  }
  if (behavior === "incomplete") {
    out({ success: true, text: "missing counts" });
    continue;
  }
  if (behavior === "fail") {
    out({ success: false, error: "Unreadable document: not a zip" });
    continue;
  }
  out({
    success: true,
    text: `text of ${path}`,
    wordCount: 3,
    charCount: 20,
    tableCount: 0,
    imageCount: 0,
    pageCount: 2,
    sectionCount: 1,
    language: "en",
    languageConfidence: 0.9,
    extraction: { name: "doc" },
    facets: {
      hasTrackedChanges: behavior === "tracked",
      hasMergedCells: false,
      hasNestedTables: false,
      hasContentControls: false,
      hasFields: false,
      hasTextBoxes: false,
      hasFootnotes: false,
      hasComments: false,
      hasRtl: false,
      hasEquations: false,
      isProtected: false,
    },
    docProps: { title: "Doc" },
    extractor: "fake/1",
  });
}
