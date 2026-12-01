// Writes docs/manual-checks.md ("Run a check by hand") from the same code as
// the dashboard's Run it yourself button (src/services/manual/doc.ts), with
// each check type's label and category from the dashboard's type list.
//
// Run it in engine/ after changing a recipe:  npx tsx scripts/manual-checks-doc.ts
// test/manual-scripts.test.ts fails when the file is out of date.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CHECK_TYPES } from "../../dashboard/app/lib/checkTypes.js";
import { manualChecksDoc } from "../src/services/manual/doc.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const target = path.join(here, "..", "..", "docs", "manual-checks.md");
fs.writeFileSync(target, manualChecksDoc(CHECK_TYPES.map((t) => ({ type: t.type, label: t.label, category: t.category }))));
console.log(`Wrote ${target}`);
