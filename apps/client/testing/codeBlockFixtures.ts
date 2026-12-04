// Fixtures of the code block tests (CodeBlock.test.tsx): a reply cut into chunks where a model's
// stream might end, with fences of a language, of none, and a line too long for the column.
export const TS = [
  "/* the signature check",
  "   spans two lines */",
  "export function verify(body: string, secret: string): boolean {",
  "  const raw = Buffer.from(body, \"utf8\"); // bytes, not the parsed JSON",
  "  const sig = hmac(secret, raw);",
  "  return timingSafeEqual(sig, expected) && raw.length > 0;",
  "}",
].join("\n");
export const LONG_LINE = "const result = await fetchTheThing(firstArgument, secondArgument, thirdArgument, fourthArgument, fifthArgument, sixthArgument);";

/** The reply, cut where chunks of a model's stream would end: mid-word, mid-line, mid-fence. */
export const CHUNKS = [
  "Look at @mac first. The check ",
  "lives in `verify()`:\n\n```t",
  "s\n" + TS.split("\n").slice(0, 3).join("\n") + "\n",
  TS.split("\n").slice(3, 5).join("\n") + "\n  return tim",
  "ingSafeEqual(sig, expected) && raw.length > 0;\n}\n```\n\n",
  "Then run it:\n\n```\nbun test verify\n```\n\n",
  "Last, a long one:\n\n```ts\n" + LONG_LINE + "\n```\n",
];
export const FULL = CHUNKS.join("");
