import { d, type Schema } from "desy";

type Content = { type: "input_text"; text: string } | { type: "input_image"; image_url: string; detail?: "auto" };
export type MessageInput = [{ type?: "message"; role: "user"; content: Content[] }];
type PromptBlock = { type: "text"; text: string } | { type: "image"; mimeType: string; data: string };

// Leave space for agy to wrap one user step, including ACP session context.
export const maxInputBytes = 180 * 1024;

export function countInputBytes(input: string | MessageInput): number {
  if (typeof input === "string") {
    return Buffer.byteLength(input, "utf8");
  }
  let bytes = 0;
  for (const part of input[0].content) {
    if (part.type === "input_text") {
      bytes += Buffer.byteLength(part.text, "utf8");
    }
  }
  return bytes;
}

function createObject(fields: Record<string, Schema<any>>): ReturnType<typeof d.object> {
  const schema = d.mixed();
  schema.test((value) => Array.isArray(value) ? "Expected an object" : "");
  return schema.object(Object.assign(Object.create(null), fields));
}

function checkImage(url: string): boolean {
  const comma = url.indexOf(",");
  if (comma < 0 || comma > 32) {
    return false;
  }
  const header = url.slice(0, comma);
  if (!["data:image/jpeg;base64", "data:image/png;base64", "data:image/webp;base64", "data:image/gif;base64"].includes(header)) {
    return false;
  }
  const encoded = url.slice(comma + 1);
  if (!encoded || encoded.length % 4 !== 0) {
    return false;
  }
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.toString("base64") !== encoded) {
    return false;
  }
  switch (header) {
    case "data:image/png;base64":
      return bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
    case "data:image/jpeg;base64":
      return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    case "data:image/webp;base64":
      return bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP";
    default:
      return ["GIF87a", "GIF89a"].includes(bytes.toString("latin1", 0, 6));
  }
}

const text = createObject({
  type: d.string().oneOf(["input_text"]),
  text: d.string().test((value) => value.trim() ? "" : "Expected text"),
});
const image = createObject({
  type: d.string().oneOf(["input_image"]),
  image_url: d.string().test((value) => checkImage(value) ? "" : "Expected inline image"),
  detail: d.mixed().oneOf([d.string().oneOf(["auto"])]).undefinable(),
});
const messages = d.array(createObject({
  type: d.mixed().oneOf([d.string().oneOf(["message"])]).undefinable(),
  role: d.string().oneOf(["user"]),
  content: d.array(d.mixed().oneOf([text, image])).min(1),
})).min(1).max(1);

export function checkInput(input: unknown): input is string | MessageInput {
  if (typeof input === "string") {
    return input.trim().length > 0;
  }
  return messages.validate(input) === "";
}

export function buildPrompt(input: MessageInput): PromptBlock[] {
  return input[0].content.map((part) => {
    if (part.type === "input_text") {
      return { type: "text", text: part.text };
    }
    const url = part.image_url;
    return { type: "image", mimeType: url.slice(5, url.indexOf(";")), data: url.slice(url.indexOf(",") + 1) };
  });
}
