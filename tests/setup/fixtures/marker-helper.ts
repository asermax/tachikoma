import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TEST_TMP_ROOT_ENV } from "../temp-dir-global.ts";

export const FIXTURE_MARKER_ENV = "TACHIKOMA_FIXTURE_MARKER";

export interface FileRunRecord {
  file: string;
  tmpdir: string;
  runRoot: string | undefined;
  priorDirsStillPresent: string[];
}

export const recordFileRun = (file: string): FileRunRecord => {
  const markerPath = process.env[FIXTURE_MARKER_ENV];
  if (!markerPath) throw new Error(`${FIXTURE_MARKER_ENV} must be set`);

  const prior: FileRunRecord[] = existsSync(markerPath)
    ? readFileSync(markerPath, "utf8")
        .trim()
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as FileRunRecord)
    : [];

  const priorDirsStillPresent = prior.map((entry) => entry.tmpdir).filter((dir) => existsSync(dir));

  const currentTmp = tmpdir();
  const created = mkdtempSync(join(currentTmp, `tachi-${file}-`));
  writeFileSync(join(created, "artifact.txt"), `${file}\n`, "utf8");

  const record: FileRunRecord = {
    file,
    tmpdir: currentTmp,
    runRoot: process.env[TEST_TMP_ROOT_ENV],
    priorDirsStillPresent,
  };
  appendFileSync(markerPath, `${JSON.stringify(record)}\n`, "utf8");
  return record;
};
