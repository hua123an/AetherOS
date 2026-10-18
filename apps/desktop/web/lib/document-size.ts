const textEncoder = new TextEncoder();

/** Return the UTF-8 encoded byte length of document text. */
export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}
