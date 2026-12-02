import { readFileSync } from "node:fs";

export const suiteFile = (path: string) => new URL(`conformance-suite/${path}`, import.meta.url);
export const readSuiteJson = <T>(path: string): T => JSON.parse(readFileSync(suiteFile(path), "utf8")) as T;
