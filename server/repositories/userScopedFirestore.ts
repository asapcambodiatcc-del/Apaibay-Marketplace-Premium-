import { FirebaseConfig } from '../config/firebaseEnvironment';

export interface UserScopedWriteOp {
  type: 'set' | 'update' | 'delete';
  docPath: string;
  data?: Record<string, any>;
  merge?: boolean;
}

export interface UserScopedDocSnapshot {
  id: string;
  exists: boolean;
  data?: Record<string, any>;
}

const previewIdempotencyStore = new Map<string, Record<string, any>>();
let testUserFirestoreFetchOverride: typeof fetch | null = null;

export function __setTestUserFirestoreFetch(fetchFn: typeof fetch | null): void {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('SECURITY_VIOLATION: __setTestUserFirestoreFetch is only allowed in test mode.');
  }
  testUserFirestoreFetchOverride = fetchFn;
}

export function __clearPreviewIdempotencyStoreForTests(): void {
  if (process.env.NODE_ENV === 'test') {
    previewIdempotencyStore.clear();
  }
}

function getFirestoreFetch(): typeof fetch {
  if (process.env.NODE_ENV === 'test' && testUserFirestoreFetchOverride) {
    return testUserFirestoreFetchOverride;
  }
  return fetch;
}

function isServerOnlyIdempotencyPath(docPath: string): boolean {
  const normalized = docPath.replace(/^\/+|\/+$/g, '');
  return normalized.startsWith('idempotency_keys/');
}

function getDatabaseResourceName(config: FirebaseConfig): string {
  const dbId = config.firestoreDatabaseId || '(default)';
  return `projects/${config.projectId}/databases/${dbId}`;
}

function getDocumentsRootUrl(config: FirebaseConfig): string {
  return `https://firestore.googleapis.com/v1/${getDatabaseResourceName(config)}/documents`;
}

function buildApiKeyQuery(config: FirebaseConfig): string {
  return config.apiKey ? `?key=${encodeURIComponent(config.apiKey)}` : '';
}

function isFieldValueSentinel(val: any): boolean {
  if (!val || typeof val !== 'object') return false;
  const ctorName = val?.constructor?.name || '';
  return ctorName.includes('ServerTimestamp') || ctorName.includes('FieldValue');
}

export function encodeFirestoreValue(val: any): Record<string, any> {
  if (val === null) {
    return { nullValue: null };
  }
  if (val instanceof Date) {
    return { timestampValue: val.toISOString() };
  }
  if (isFieldValueSentinel(val)) {
    return { timestampValue: new Date().toISOString() };
  }
  if (typeof val === 'string') {
    return { stringValue: val };
  }
  if (typeof val === 'boolean') {
    return { booleanValue: val };
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) {
      return { nullValue: null };
    }
    if (Number.isInteger(val) && Number.isSafeInteger(val)) {
      return { integerValue: String(val) };
    }
    return { doubleValue: val };
  }
  if (Array.isArray(val)) {
    return {
      arrayValue: {
        values: val.filter((item) => item !== undefined).map((item) => encodeFirestoreValue(item)),
      },
    };
  }
  if (typeof val === 'object') {
    const fields: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) {
        fields[k] = encodeFirestoreValue(v);
      }
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

export function encodeFirestoreFields(obj: Record<string, any>): Record<string, any> {
  const fields: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined) {
      fields[k] = encodeFirestoreValue(v);
    }
  }
  return fields;
}

export function decodeFirestoreValue(raw: any): any {
  if (!raw || typeof raw !== 'object') return undefined;
  if ('nullValue' in raw) return null;
  if ('booleanValue' in raw) return Boolean(raw.booleanValue);
  if ('integerValue' in raw) return Number(raw.integerValue);
  if ('doubleValue' in raw) return Number(raw.doubleValue);
  if ('stringValue' in raw) return String(raw.stringValue);
  if ('timestampValue' in raw) return String(raw.timestampValue);
  if ('bytesValue' in raw) return String(raw.bytesValue);
  if ('referenceValue' in raw) return String(raw.referenceValue);
  if ('arrayValue' in raw) {
    const vals = Array.isArray(raw.arrayValue?.values) ? raw.arrayValue.values : [];
    return vals.map((v: any) => decodeFirestoreValue(v));
  }
  if ('mapValue' in raw) {
    return decodeFirestoreFields(raw.mapValue?.fields || {});
  }
  return undefined;
}

export function decodeFirestoreFields(fields: Record<string, any> | undefined): Record<string, any> {
  const out: Record<string, any> = {};
  if (!fields || typeof fields !== 'object') return out;
  for (const [k, v] of Object.entries(fields)) {
    const decoded = decodeFirestoreValue(v);
    if (decoded !== undefined) {
      out[k] = decoded;
    }
  }
  return out;
}

function buildRestError(status: number, body: any, fallback: string): Error & { statusCode?: number; code?: string } {
  const apiErr = body?.error || (Array.isArray(body) ? body[0]?.error : undefined);
  const message =
    typeof apiErr?.message === 'string' && apiErr.message.trim()
      ? apiErr.message.trim()
      : fallback;
  const errStatus = typeof apiErr?.status === 'string' ? apiErr.status : '';
  const err: any = new Error(message);
  err.statusCode = status;
  err.code = errStatus || (status === 403 ? 'permission-denied' : status === 401 ? 'unauthenticated' : 'firestore-rest-error');
  return err;
}

export async function userFirestoreGetDoc(
  docPath: string,
  userToken: string,
  config: FirebaseConfig
): Promise<UserScopedDocSnapshot> {
  const normalized = docPath.replace(/^\/+|\/+$/g, '');
  const id = normalized.split('/').pop() || '';

  if (isServerOnlyIdempotencyPath(normalized)) {
    const cached = previewIdempotencyStore.get(normalized);
    return {
      id,
      exists: Boolean(cached),
      data: cached ? JSON.parse(JSON.stringify(cached)) : undefined,
    };
  }

  const fullName = `${getDatabaseResourceName(config)}/documents/${normalized}`;
  const url = `${getDocumentsRootUrl(config)}:batchGet${buildApiKeyQuery(config)}`;
  const res = await getFirestoreFetch()(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${userToken}`,
    },
    body: JSON.stringify({
      documents: [fullName],
    }),
  });

  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }

  if (!res.ok) {
    throw buildRestError(res.status, parsed, `Firestore REST batchGet failed (${res.status}) for ${normalized}`);
  }

  const item = Array.isArray(parsed) ? parsed[0] : parsed;
  if (item?.found) {
    return {
      id,
      exists: true,
      data: decodeFirestoreFields(item.found.fields),
    };
  }
  return {
    id,
    exists: false,
    data: undefined,
  };
}

export async function userFirestoreGetDocs(
  collectionPath: string,
  filters: Array<{ field: string; op: string; value: any }>,
  userToken: string,
  config: FirebaseConfig
): Promise<Array<{ id: string; data: Record<string, any> }>> {
  const normalized = collectionPath.replace(/^\/+|\/+$/g, '');
  const parts = normalized.split('/').filter(Boolean);
  const collectionId = parts.pop() || normalized;
  const parentSuffix = parts.length > 0 ? `/${parts.join('/')}` : '';
  const url = `${getDocumentsRootUrl(config)}${parentSuffix}:runQuery${buildApiKeyQuery(config)}`;

  const opMap: Record<string, string> = {
    '==': 'EQUAL',
    '!=': 'NOT_EQUAL',
    '<': 'LESS_THAN',
    '<=': 'LESS_THAN_OR_EQUAL',
    '>': 'GREATER_THAN',
    '>=': 'GREATER_THAN_OR_EQUAL',
    in: 'IN',
    'array-contains': 'ARRAY_CONTAINS',
  };

  const structuredQuery: Record<string, any> = {
    from: [{ collectionId }],
  };

  const validFilters = filters.filter((f) => f && f.field && opMap[f.op]);
  if (validFilters.length === 1) {
    const f = validFilters[0];
    structuredQuery.where = {
      fieldFilter: {
        field: { fieldPath: f.field },
        op: opMap[f.op],
        value: encodeFirestoreValue(f.value),
      },
    };
  } else if (validFilters.length > 1) {
    structuredQuery.where = {
      compositeFilter: {
        op: 'AND',
        filters: validFilters.map((f) => ({
          fieldFilter: {
            field: { fieldPath: f.field },
            op: opMap[f.op],
            value: encodeFirestoreValue(f.value),
          },
        })),
      },
    };
  }

  const res = await getFirestoreFetch()(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${userToken}`,
    },
    body: JSON.stringify({ structuredQuery }),
  });

  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }

  if (!res.ok) {
    throw buildRestError(res.status, parsed, `Firestore REST runQuery failed (${res.status}) for ${normalized}`);
  }

  const rows = Array.isArray(parsed) ? parsed : [];
  const results: Array<{ id: string; data: Record<string, any> }> = [];
  for (const row of rows) {
    if (row?.document?.name) {
      const docId = String(row.document.name).split('/').pop() || '';
      results.push({
        id: docId,
        data: decodeFirestoreFields(row.document.fields),
      });
    }
  }
  return results;
}

export async function userFirestoreCommitWrites(
  ops: UserScopedWriteOp[],
  userToken: string,
  config: FirebaseConfig
): Promise<void> {
  if (!ops || ops.length === 0) return;

  const idempotencyOps: UserScopedWriteOp[] = [];
  const remoteWrites: any[] = [];
  const dbRoot = getDatabaseResourceName(config);

  for (const op of ops) {
    const normalized = op.docPath.replace(/^\/+|\/+$/g, '');
    if (isServerOnlyIdempotencyPath(normalized)) {
      idempotencyOps.push({ ...op, docPath: normalized });
      continue;
    }

    const fullName = `${dbRoot}/documents/${normalized}`;
    if (op.type === 'delete') {
      remoteWrites.push({ delete: fullName });
      continue;
    }

    const payload = op.data || {};
    const fields = encodeFirestoreFields(payload);
    const fieldPaths = Object.keys(fields);

    if (op.type === 'update') {
      remoteWrites.push({
        update: {
          name: fullName,
          fields,
        },
        updateMask: { fieldPaths },
        currentDocument: { exists: true },
      });
    } else if (op.merge) {
      remoteWrites.push({
        update: {
          name: fullName,
          fields,
        },
        updateMask: { fieldPaths },
      });
    } else {
      remoteWrites.push({
        update: {
          name: fullName,
          fields,
        },
      });
    }
  }

  if (remoteWrites.length > 0) {
    const url = `${getDocumentsRootUrl(config)}:commit${buildApiKeyQuery(config)}`;
    const res = await getFirestoreFetch()(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userToken}`,
      },
      body: JSON.stringify({ writes: remoteWrites }),
    });

    const text = await res.text();
    let parsed: any = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      throw buildRestError(res.status, parsed, `Firestore REST commit failed (${res.status})`);
    }
  }

  for (const op of idempotencyOps) {
    if (op.type === 'delete') {
      previewIdempotencyStore.delete(op.docPath);
    } else if (op.type === 'set' || op.type === 'update') {
      const existing = previewIdempotencyStore.get(op.docPath) || {};
      const nextVal =
        op.type === 'update' || op.merge
          ? { ...existing, ...(op.data || {}) }
          : { ...(op.data || {}) };
      previewIdempotencyStore.set(op.docPath, JSON.parse(JSON.stringify(nextVal)));
    }
  }
}
