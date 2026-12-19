/** Stable supported host toolchains; verified compile runtimes have separate exact pins. */
export const supportedBunRange = ">=1.3.13 <1.4 || >=1.4.2 <1.6";

export function supportedBunVersion(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^1\.(3|4|5)\.(0|[1-9]\d*)$/.exec(value);
  return Boolean(match && (match[1] === "3" ? Number(match[2]) >= 13 : match[1] === "5" || Number(match[2]) >= 2));
}
