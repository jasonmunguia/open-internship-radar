const STORAGE_KEY = "attachmentOperationLatch";
const IDENTIFIER = /^[A-Za-z0-9._:-]{1,256}$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{2,80}$/;
const SHA256 = /^[a-f\d]{64}$/;
const MAX_RECORDS = 512;

function failure() {
  const error = new Error("ATTACHMENT_LATCH_FAILED");
  error.code = "ATTACHMENT_LATCH_FAILED";
  return error;
}

function operationKey(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || !IDENTIFIER.test(value.runId ?? "") || !IDENTIFIER.test(value.operationId ?? "")) {
    throw failure();
  }
  return `${value.runId}\u0000${value.operationId}`;
}

function publicReceipt(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || !["resume", "transcript"].includes(value.kind)
      || typeof value.basename !== "string" || !value.basename || value.basename.length > 1024
      || /[\\/\u0000-\u001f\u007f]/.test(value.basename)
      || !SHA256.test(value.sha256 ?? "")
      || !Number.isSafeInteger(value.sizeBytes) || value.sizeBytes <= 0
      || value.count !== 1 || value.verified !== true) throw failure();
  return Object.freeze({
    kind: value.kind,
    basename: value.basename,
    sha256: value.sha256,
    sizeBytes: value.sizeBytes,
    count: 1,
    verified: true
  });
}

function storedRecords(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_RECORDS) throw failure();
  const seen = new Set();
  return value.map(record => {
    if (!record || typeof record !== "object" || Array.isArray(record)) throw failure();
    const key = operationKey(record);
    if (seen.has(key) || !["claimed", "attempted", "verified", "uncertain", "failed_before_set"].includes(record.status)) throw failure();
    seen.add(key);
    const result = { runId: record.runId, operationId: record.operationId, status: record.status };
    if (Number.isSafeInteger(record.updatedAt) && record.updatedAt >= 0) result.updatedAt = record.updatedAt;
    if (record.status === "verified") result.receipt = publicReceipt(record.receipt);
    if (["uncertain", "failed_before_set"].includes(record.status)) {
      if (!ERROR_CODE.test(record.code ?? "")) throw failure();
      result.code = record.code;
    }
    return result;
  });
}

export function createAttachmentOperationLatch(storage, { clock = Date.now } = {}) {
  if (!storage || typeof storage.get !== "function" || typeof storage.set !== "function" || typeof clock !== "function") throw failure();
  let queue = Promise.resolve();

  function mutate(operation) {
    const result = queue.then(async () => {
      let records;
      try { records = storedRecords((await storage.get(STORAGE_KEY))[STORAGE_KEY]); }
      catch { throw failure(); }
      const value = await operation(records);
      if (value?.write === true) {
        try { await storage.set({ [STORAGE_KEY]: records }); }
        catch { throw failure(); }
      }
      return value?.result;
    });
    queue = result.catch(() => {});
    return result;
  }

  return Object.freeze({
    claim(key) {
      const id = operationKey(key);
      return mutate(records => {
        if (records.some(record => operationKey(record) === id)) return { result: false };
        if (records.length >= MAX_RECORDS) throw failure();
        records.push({ ...key, status: "claimed", updatedAt: clock() });
        return { write: true, result: true };
      });
    },
    markAttempted(key) {
      const id = operationKey(key);
      return mutate(records => {
        const record = records.find(item => operationKey(item) === id);
        if (!record || record.status !== "claimed") throw failure();
        record.status = "attempted";
        record.updatedAt = clock();
        return { write: true, result: true };
      });
    },
    settle(key, outcome) {
      const id = operationKey(key);
      return mutate(records => {
        const record = records.find(item => operationKey(item) === id);
        if (!record || !outcome || typeof outcome !== "object" || Array.isArray(outcome)) throw failure();
        if (outcome.status === "failed_before_set") {
          if (record.status !== "claimed" || !ERROR_CODE.test(outcome.code ?? "")) throw failure();
          record.status = outcome.status;
          record.code = outcome.code;
        } else if (outcome.status === "uncertain") {
          if (record.status !== "attempted" || !ERROR_CODE.test(outcome.code ?? "")) throw failure();
          record.status = outcome.status;
          record.code = outcome.code;
        } else if (outcome.status === "verified") {
          if (record.status !== "attempted") throw failure();
          record.status = outcome.status;
          record.receipt = publicReceipt(outcome.receipt);
        } else {
          throw failure();
        }
        record.updatedAt = clock();
        return { write: true, result: true };
      });
    },
    lookup(key) {
      const id = operationKey(key);
      return mutate(records => {
        const record = records.find(item => operationKey(item) === id);
        if (!record) return { result: null };
        const result = { status: record.status };
        if (record.code) result.code = record.code;
        if (record.receipt) result.receipt = record.receipt;
        return { result: Object.freeze(result) };
      });
    }
  });
}

export const ATTACHMENT_OPERATION_STORAGE_KEY = STORAGE_KEY;
