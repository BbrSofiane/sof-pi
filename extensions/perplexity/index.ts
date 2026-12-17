/** Evidence-first v1 registration. No network on load. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerWebTools, type WebToolOptions } from "./web-tools.ts";

export type PerplexityExtensionOptions = WebToolOptions;
/** Instance-local fixture seams; the default entry point always uses production adapters. */
export function registerPerplexityExtension(pi: ExtensionAPI, options: PerplexityExtensionOptions = {}): void {
  registerWebTools(pi, options);
}
export default function (pi: ExtensionAPI): void { registerPerplexityExtension(pi); }
