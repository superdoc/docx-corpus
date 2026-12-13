import { builtOnProjects, featuredProjects } from "../lib/corpus-users";
import { renderUsedBy, withUsedBy } from "../lib/readme-used-by";

const path = new URL("../../../../README.md", import.meta.url);
const readme = await Bun.file(path).text();
const updated = withUsedBy(readme, renderUsedBy(featuredProjects, builtOnProjects.length));

if (process.argv.includes("--write")) {
  if (updated !== readme) await Bun.write(path, updated);
} else if (updated !== readme) {
  process.stderr.write(
    "README.md's Used by list doesn't match apps/site/src/data/corpus-users.json. Run `bun run readme:used-by`.\n",
  );
  process.exitCode = 1;
}
