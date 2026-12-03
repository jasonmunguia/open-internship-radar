const DEFAULT_MAX_INPUT_BYTES = 48 * 1024;
const DEFAULT_MAX_OUTPUT_BYTES = 24 * 1024;

function plainObject(value) {
  return value !== null
    && typeof value === "object"
    && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function positiveLimit(value, name) {
  if (!Number.isSafeInteger(value) || value < 32 || value > 1024 * 1024) {
    throw new TypeError(`Invalid model ${name}.`);
  }
  return value;
}

function boundedTask(value) {
  if (typeof value !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(value)) {
    throw new TypeError("Invalid model task.");
  }
  return value;
}

function jsonClone(value, name) {
  let encoded;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw new TypeError(`Invalid model ${name}.`);
  }
  if (encoded === undefined) throw new TypeError(`Invalid model ${name}.`);
  try {
    return { encoded, value: JSON.parse(encoded) };
  } catch {
    throw new TypeError(`Invalid model ${name}.`);
  }
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function matchesSchema(value, schema, depth = 0) {
  if (!plainObject(schema) || depth > 32) return false;
  if (Object.hasOwn(schema, "const") && value !== schema.const) return false;
  if (schema.type === "object") {
    if (!plainObject(value)) return false;
    const properties = plainObject(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    if (required.some(key => typeof key !== "string" || !Object.hasOwn(value, key))) return false;
    if (schema.additionalProperties === false
      && Object.keys(value).some(key => !Object.hasOwn(properties, key))) return false;
    return Object.entries(value).every(([key, child]) => (
      !Object.hasOwn(properties, key) || matchesSchema(child, properties[key], depth + 1)
    ));
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) return false;
    if (Number.isInteger(schema.minItems) && value.length < schema.minItems) return false;
    if (Number.isInteger(schema.maxItems) && value.length > schema.maxItems) return false;
    if (schema.uniqueItems === true
      && new Set(value.map(item => JSON.stringify(item))).size !== value.length) return false;
    return schema.items === undefined || value.every(item => matchesSchema(item, schema.items, depth + 1));
  }
  if (schema.type === "string") {
    return typeof value === "string"
      && (!Number.isInteger(schema.minLength) || value.length >= schema.minLength)
      && (!Number.isInteger(schema.maxLength) || value.length <= schema.maxLength);
  }
  if (schema.type === "integer") {
    return Number.isSafeInteger(value)
      && (typeof schema.minimum !== "number" || value >= schema.minimum)
      && (typeof schema.maximum !== "number" || value <= schema.maximum);
  }
  if (schema.type === "number") {
    return typeof value === "number" && Number.isFinite(value)
      && (typeof schema.minimum !== "number" || value >= schema.minimum)
      && (typeof schema.maximum !== "number" || value <= schema.maximum);
  }
  if (schema.type === "boolean") return typeof value === "boolean";
  if (schema.type === "null") return value === null;
  return schema.type === undefined;
}

export class ModelClientError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ModelClientError";
    this.code = code;
  }
}

export function createModelClient({
  request,
  maxInputBytes = DEFAULT_MAX_INPUT_BYTES,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES
} = {}) {
  if (typeof request !== "function") throw new TypeError("Model request adapter is required.");
  const inputLimit = positiveLimit(maxInputBytes, "input limit");
  const outputLimit = positiveLimit(maxOutputBytes, "output limit");

  return Object.freeze({
    async completeJson({ task, context, responseSchema } = {}) {
      const safeTask = boundedTask(task);
      const safeContext = jsonClone(context, "context");
      const safeSchema = jsonClone(responseSchema, "response schema");
      if (!plainObject(safeContext.value) || !plainObject(safeSchema.value)) {
        throw new TypeError("Model context and response schema must be objects.");
      }
      const requestBytes = Buffer.byteLength(JSON.stringify({
        task: safeTask,
        context: safeContext.value,
        responseSchema: safeSchema.value
      }));
      if (requestBytes > inputLimit) {
        throw new ModelClientError("MODEL_INPUT_LIMIT", "Model input limit exceeded.");
      }

      const boundedRequest = deepFreeze({
        task: safeTask,
        context: safeContext.value,
        responseSchema: safeSchema.value
      });
      let response;
      try {
        response = await request(boundedRequest);
      } catch {
        throw new ModelClientError("MODEL_REQUEST_FAILED", "Model request failed.");
      }
      if (typeof response !== "string" || Buffer.byteLength(response) > outputLimit) {
        throw new ModelClientError("MODEL_RESPONSE_INVALID", "Invalid structured response from model.");
      }

      let parsed;
      try {
        parsed = JSON.parse(response);
      } catch {
        throw new ModelClientError("MODEL_RESPONSE_INVALID", "Invalid structured response from model.");
      }
      if (!plainObject(parsed)) {
        throw new ModelClientError("MODEL_RESPONSE_INVALID", "Invalid structured response from model.");
      }
      if (!matchesSchema(parsed, safeSchema.value)) {
        throw new ModelClientError("MODEL_RESPONSE_SCHEMA", "Model response did not match the required schema.");
      }
      return deepFreeze(parsed);
    }
  });
}

export function isPlainModelObject(value) {
  return plainObject(value);
}

export function freezeModelValue(value) {
  return deepFreeze(value);
}
