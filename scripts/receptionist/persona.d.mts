/** Types for persona.mjs, so the TypeScript server can share Julia's persona with the setup scripts. */
export const SHOP: { name: string; hours: string; timeZone: string; services: string };
export const GREETING: string;
export function buildInstructions(opts?: { dateVar?: string | null }): string;
type JsonSchema = { type: "object"; properties: Record<string, { type: string; description: string }>; required: string[] };
export const TOOLS: Record<"check_availability" | "book_appointment", { description: string; parameters: JsonSchema }>;
export const TOOL_PATHS: Record<"check_availability" | "book_appointment", string>;
