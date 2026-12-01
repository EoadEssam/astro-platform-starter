import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// Round 13 (owner request 2026-11-29 23:58): the 1.5.0 only adds to the approved 1.4.0, so a client written for
// 1.4.0 keeps working. Compared with the approved 1.4.0 kept byte for byte in
// docs/ambs-integration/evidence/contract-1.4.0 (main 386486d; its SHA-256 is checked here first). "Only adds" means:
// - every 1.4.0 path, method and operationId is still there; no parameter became required and none was added as required;
// - every 1.4.0 request body and every 1.4.0 response body is the same schema, with every $ref resolved;
// - every 1.4.0 status of every operation is still answered; a header added to a response is optional;
// - every 1.4.0 schema is unchanged, the ErrorCode enum included (no new code a 1.4.0 client would not know).
const APPROVED_SHA256 = '98669d8b6b16ad5fae42f9ef7925eee49bbf23a575fd1b9567981685b8c46fda';
const oldText = readFileSync(new URL('../docs/ambs-integration/evidence/contract-1.4.0/openapi.yaml', import.meta.url));
const OLD = parse(oldText.toString('utf8'));
// 1.5.1 draft (2026-12-01): 1.5.0 is now kept byte for byte in evidence/contract-1.5.0 (SHA-256 checked below), so this
// file keeps comparing the approved 1.5.0 with the approved 1.4.0, as it was written to. 1.5.1 against 1.5.0 is
// tests/api-contract-1.5.1.test.ts.
const NEW_SHA256 = '0104320bb957ace4c759437dca6f7a3efe6f451bcb0e609c85e6e11c442a9092';
const newText = readFileSync(new URL('../docs/ambs-integration/evidence/contract-1.5.0/openapi.yaml', import.meta.url));
const NEW = parse(newText.toString('utf8'));
const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

const at = (doc: any, ref: string) =>
    ref
        .replace(/^#\//, '')
        .split('/')
        .map((k) => k.replace(/~1/g, '/').replace(/~0/g, '~'))
        .reduce((o: any, k) => (o ? o[k] : undefined), doc);
// every $ref replaced by what it names (cycles cut), extensions and prose dropped: the shape a client depends on
const shape = (doc: any, n: any, seen: string[] = []): any => {
    if (Array.isArray(n)) return n.map((v) => shape(doc, v, seen));
    if (!n || typeof n !== 'object') return n;
    if (typeof n.$ref === 'string') return seen.includes(n.$ref) ? { cycle: n.$ref } : shape(doc, at(doc, n.$ref), [...seen, n.$ref]);
    const out: any = {};
    for (const [k, v] of Object.entries(n))
        if (!k.startsWith('x-') && !['description', 'summary', 'example', 'examples', 'title'].includes(k)) out[k] = shape(doc, v, seen);
    return out;
};
const ops = (doc: any) =>
    Object.entries(doc.paths as Record<string, any>).flatMap(([path, item]) =>
        METHODS.filter((m) => item[m]).map((m) => ({ key: `${m.toUpperCase()} ${path}`, path, item, op: item[m] }))
    );
const params = (doc: any, o: { item: any; op: any }) =>
    [...(o.item.parameters ?? []), ...(o.op.parameters ?? [])].map((p: any) => (p.$ref ? at(doc, p.$ref) : p));
const response = (doc: any, r: any) => (r?.$ref ? at(doc, r.$ref) : r);

describe('1.5.0 against the approved 1.4.0: additions only', () => {
    it('compares with the approved 1.4.0, byte for byte', () => {
        expect(createHash('sha256').update(oldText).digest('hex')).toBe(APPROVED_SHA256);
        expect(createHash('sha256').update(newText).digest('hex')).toBe(NEW_SHA256);
        expect(OLD.info.version).toBe('1.4.0');
        expect(NEW.info.version).toBe('1.5.0');
    });

    it('keeps every path, method and operationId, and adds only the lookup', () => {
        const before = new Map(ops(OLD).map((o) => [o.key, o.op.operationId]));
        const after = new Map(ops(NEW).map((o) => [o.key, o.op.operationId]));
        for (const [k, id] of before) expect([k, after.get(k)]).toEqual([k, id]);
        expect([...after.keys()].filter((k) => !before.has(k))).toEqual(['GET /expense-operations/lookup']);
    });

    it('requires no new parameter and makes none required', () => {
        for (const o of ops(OLD)) {
            const n = ops(NEW).find((x) => x.key === o.key)!;
            const was = new Map(params(OLD, o).map((p: any) => [`${p.in}:${p.name}`, p]));
            for (const p of params(NEW, n)) {
                const k = `${p.in}:${p.name}`;
                const old = was.get(k);
                if (!old) expect([o.key, k, Boolean(p.required)]).toEqual([o.key, k, false]);
                else expect([o.key, k, Boolean(p.required)]).toEqual([o.key, k, Boolean(old.required)]);
                if (old) expect([o.key, k, shape(NEW, p.schema)]).toEqual([o.key, k, shape(OLD, old.schema)]);
            }
            for (const k of was.keys()) expect([o.key, k, params(NEW, n).some((p: any) => `${p.in}:${p.name}` === k)]).toEqual([o.key, k, true]);
        }
    });

    it('keeps every request body the same schema', () => {
        for (const o of ops(OLD).filter((o) => o.op.requestBody)) {
            const n = ops(NEW).find((x) => x.key === o.key)!;
            expect([o.key, shape(NEW, n.op.requestBody)]).toEqual([o.key, shape(OLD, o.op.requestBody)]);
        }
    });

    it('keeps every status with the same body, and adds only optional headers', () => {
        let compared = 0;
        for (const o of ops(OLD)) {
            const n = ops(NEW).find((x) => x.key === o.key)!;
            for (const [status, r] of Object.entries(o.op.responses as Record<string, any>)) {
                const before = response(OLD, r);
                const after = response(NEW, n.op.responses[status]);
                expect([o.key, status, Boolean(after)]).toEqual([o.key, status, true]);
                expect([o.key, status, shape(NEW, after.content ?? null)]).toEqual([o.key, status, shape(OLD, before.content ?? null)]);
                const oldHeaders = Object.keys(before.headers ?? {});
                for (const [h, v] of Object.entries((after.headers ?? {}) as Record<string, any>)) {
                    const header = v.$ref ? at(NEW, v.$ref) : v;
                    if (oldHeaders.includes(h)) expect([o.key, status, h, shape(NEW, header)]).toEqual([o.key, status, h, shape(OLD, before.headers[h])]);
                    else expect([o.key, status, h, Boolean(header.required)]).toEqual([o.key, status, h, false]);
                }
                for (const h of oldHeaders) expect([o.key, status, h, h in (after.headers ?? {})]).toEqual([o.key, status, h, true]);
                compared++;
            }
        }
        expect(compared).toBeGreaterThan(150);
    });

    it('keeps every 1.4.0 schema unchanged, and adds no error code', () => {
        for (const [name, s] of Object.entries(OLD.components.schemas as Record<string, any>))
            expect([name, shape(NEW, NEW.components.schemas[name])]).toEqual([name, shape(OLD, s)]);
        expect(NEW.components.schemas.ErrorCode.enum).toEqual(OLD.components.schemas.ErrorCode.enum);
        const added = Object.keys(NEW.components.schemas).filter((k) => !(k in OLD.components.schemas));
        expect(added.sort()).toEqual(['ExpenseOperation', 'ExpenseOperationResponse']);
    });
});
