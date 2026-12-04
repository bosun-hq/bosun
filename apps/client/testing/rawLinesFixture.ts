export const SHORT = JSON.stringify({ tool: "deploy", input: { service: "relay" } }, null, 2);
/** 450 lines, indented, joined with carriage returns and line feeds. */
export const LONG = Array.from({ length: 450 }, (_, i) => `${"  ".repeat(i % 3)}"line${i}": ${i}`).join("\r\n");
