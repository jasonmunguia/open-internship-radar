import { EMAIL_TRACKS, MESSAGE_TYPES } from "./constants.js";

const MESSAGE_TYPE_VALUES = new Set(Object.values(MESSAGE_TYPES));

export function assertEmailTrack(value) {
  if (!EMAIL_TRACKS.includes(value)) {
    throw new TypeError("Email track must be either edu or personal.");
  }

  return value;
}

export function validMessageId(value) {
  return typeof value === "string" && value.trim() !== "" && value.length <= 256;
}

export function assertMessage(message) {
  if (message === null || typeof message !== "object" || Array.isArray(message)) {
    throw new TypeError("Message must be an object.");
  }

  if (!validMessageId(message.id)) {
    throw new TypeError("Message id must be a non-empty string.");
  }

  if (Object.keys(message).some(key => !["id", "type", "payload"].includes(key))) {
    throw new TypeError("Message envelope contains an unexpected key.");
  }

  if (!MESSAGE_TYPE_VALUES.has(message.type)) {
    throw new TypeError("Message type must be recognized.");
  }

  if (message.payload === null || typeof message.payload !== "object" || Array.isArray(message.payload)) {
    throw new TypeError("Message payload must be an object.");
  }

  return message;
}

export function makeReply(id, result, error) {
  return { id, result, error };
}
