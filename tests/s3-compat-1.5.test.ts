import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { createApi, memoryGeneration } from '../src/app/api/client';
import { errorText } from '../src/app/api/errors';
import { operation, undecided } from '../src/app/s3/operation';
import type { ApiRequest, ApiResponse, ExpensePaymentInput } from '../src/app/api/types';

// Round 13 (owner request 2026-11-29 23:58): does the client of this repository, written for 1.4.0, keep working when a
// gateway answers as the 1.5.0-draft says? The client is unchanged; a stub transport answers with the contract's own
// 1.5.0-draft examples and codes. What 1.5.0-draft changes for a client:
//   a retry may be answered from the durable key (a success, with X-AMBS-Idempotent-Replay); a retry may be refused 403/404
//   although the operation was recorded; 503 operation_outcome_unknown is answered in more places; a new GET path.
// The 1.4.0 client never sends a key twice (src/app/s3/operation.ts) and never reads response headers (ApiResponse has
// none), so the retry answers can only reach a newer client; what reaches this one is checked below.
const doc = parse(readFileSync(new URL('../docs/api/openapi.yaml', import.meta.url), 'utf8'));
const example = (name: string) => JSON.parse(JSON.stringify(doc.components.examples[name].value));
const PAYMENT: ExpensePaymentInput = { amount: '500.00', currency_code: 'AED', paid_on: '2026-11-20' };

function stub(answers: ((req: ApiRequest) => ApiResponse | Promise<ApiResponse>)[]) {
    const sent: ApiRequest[] = [];
    const api = createApi({
        transport: async (req) => {
            sent.push(req);
            const next = answers.shift();
            if (!next) throw new Error('no answer prepared for ' + req.method + ' ' + req.path);
            return next(req);
        },
        generation: memoryGeneration(1)
    });
    return { api, sent };
}

describe('the 1.4.0 client against 1.5.0-draft answers', () => {
    it('takes a replayed success (log or durable) as the success it is: the expense, as the server shows it now', async () => {
        const { api } = stub([() => ({ status: 200, body: example('ExpenseA1LaterReplay') })]);
        const r = await api.recordExpensePayment('SAMPLE-EXPENSE-A-1', PAYMENT, 'SAMPLE-IDEMPOTENCY-0001-abcdef');
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.data.expense.paid_amount.amount).toBe('900.00');
        const c = stub([() => ({ status: 201, body: example('ExpenseA4LaterReplay') })]);
        const created = await c.api.createExpense(
            { project_id: 'SAMPLE-PROJECT-A-1', category_id: 'SAMPLE-EXPCAT-A-1', amount: '420.00', currency_code: 'AED', incurred_on: '2026-11-29' },
            'SAMPLE-IDEMPOTENCY-0002-abcdef'
        );
        expect(created).toMatchObject({ ok: true, status: 201 });
    });

    it('keeps a 503 operation_outcome_unknown undecided and never sends it again (the 1.5.0 rule: same key only)', async () => {
        const answers = [
            () => ({ status: 503, body: { error: { code: 'operation_outcome_unknown', message: 'x' }, session: { generation: 2, context_generation: 1 } } })
        ];
        const { api, sent } = stub(answers);
        const paying = operation(
            (b: { expenseId: string; payment: ExpensePaymentInput }, key: string) => api.recordExpensePayment(b.expenseId, b.payment, key),
            {
                kind: 'payment'
            }
        );
        const r = await paying.run({ expenseId: 'SAMPLE-EXPENSE-A-1', payment: PAYMENT });
        expect(r).toMatchObject({ ok: false, status: 503, code: 'operation_outcome_unknown' });
        expect(undecided(r!)).toBe(true);
        expect(paying.state()).toBe('undecided');
        expect(await paying.run({ expenseId: 'SAMPLE-EXPENSE-A-1', payment: PAYMENT })).toBeNull(); // not sent again
        expect(sent).toHaveLength(1);
    });

    it('sends every new operation under a new key, so a first sending is never a retry', async () => {
        const ok = () => ({ status: 200, body: example('ExpenseA1') });
        const { api, sent } = stub([ok, ok]);
        const paying = operation(
            (b: { expenseId: string; payment: ExpensePaymentInput }, key: string) => api.recordExpensePayment(b.expenseId, b.payment, key),
            {
                kind: 'payment'
            }
        );
        await paying.run({ expenseId: 'SAMPLE-EXPENSE-A-1', payment: PAYMENT });
        await paying.run({ expenseId: 'SAMPLE-EXPENSE-A-1', payment: PAYMENT });
        const keys = sent.map((s) => s.headers['Idempotency-Key']);
        expect(keys).toHaveLength(2);
        expect(keys[0]).not.toBe(keys[1]);
    });

    it('reads a 403 or 404 on a first sending as nothing recorded, which 1.5.0-draft keeps true', async () => {
        for (const code of ['subscription_read_only', 'permission_denied', 'not_found'] as const) {
            const status = code === 'not_found' ? 404 : 403;
            const { api } = stub([() => ({ status, body: { error: { code, message: 'x' }, session: { generation: 2, context_generation: 1 } } })]);
            const paying = operation(
                (b: { expenseId: string; payment: ExpensePaymentInput }, key: string) => api.recordExpensePayment(b.expenseId, b.payment, key),
                {
                    kind: 'payment'
                }
            );
            const r = await paying.run({ expenseId: 'SAMPLE-EXPENSE-A-1', payment: PAYMENT });
            expect([code, undecided(r!), paying.state()]).toEqual([code, false, 'idle']);
        }
        // the contract says so for the first sending, and says a retry is different (the lookup tells)
        expect(doc.info.description).toMatch(/A 4xx answer to\s+the \*\*first\*\* sending of a key still means nothing was recorded/);
    });

    it('has a text for every code the 1.5.0-draft writes and lookup can answer', () => {
        const refs = ['/expenses', '/expenses/{expenseId}/payments', '/expense-operations/lookup'].flatMap((p) =>
            Object.values(doc.paths[p]).flatMap((op: any) =>
                Object.values(op.responses ?? {})
                    .map((r: any) => r.$ref)
                    .filter(Boolean)
            )
        );
        const codes = new Set<string>(refs.flatMap((ref: string) => doc.components.responses[ref.split('/').pop()!]['x-ambs-codes'] ?? []));
        expect(codes.size).toBeGreaterThan(20);
        for (const code of codes)
            for (const lang of ['ar', 'en'] as const) {
                const t = errorText(code as never, lang);
                expect([code, lang, t.title.length > 0 && t.body.length > 0]).toEqual([code, lang, true]);
            }
    });

    it('does not call the new lookup path, so nothing in it can break the 1.4.0 screens', () => {
        const source = readFileSync(new URL('../src/app/api/client.ts', import.meta.url), 'utf8');
        expect(source).not.toMatch(/expense-operations/);
    });
});
