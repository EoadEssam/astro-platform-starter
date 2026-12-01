import { describe, expect, it } from 'vitest';
import { createApi, memoryGeneration } from '../src/app/api/client';
import { demo, handle, initialState, type MockState } from '../src/app/api/mock-server';
import { decide, handleFailure, type Failure } from '../src/app/api/outcome';
import { LAB_KEY, labTransport } from '../src/app/s1/lab';
import { operation, type AttemptStore } from '../src/app/s3/operation';
import { ATTEMPT_RULES } from '../src/app/s3/forms';
import type { ApiRequest, ExpensePaymentInput } from '../src/app/api/types';

// The payment form of the expense screen (src/app/s3/screens/expense.ts) when its POST is answered 409 session_rotated:
// another tab chose a company a moment before, which rotated the session id (contract §4.9). Nothing of the request
// was done. The contract (§4.6) says the page repeats the request once; the repeat reaches a session whose context has
// moved on, so it is refused 409 tenant_changed, and the page reloads once to take the new context. The path below is
// the screen's own: operation() with ATTEMPT_RULES, the client, the prototype lab over the mock gateway, then the
// failure handled as the screen does (p.fail → handleFailure). SAMPLE data only.
const NOW = Date.parse('2026-11-26T21:00:00Z');
const ACCOUNTANT = 'SAMPLE-USER-2';
const EXPENSE = 'SAMPLE-EXPENSE-A-1';
const PART: ExpensePaymentInput = { amount: '100.00', currency_code: 'AED', paid_on: '2026-11-26' };

function screen(rotate: string[]) {
    const state: MockState = initialState();
    const kv = new Map<string, string>();
    const store = { read: (k: string) => kv.get(k) ?? null, write: (k: string, v: string | null) => (v === null ? kv.delete(k) : kv.set(k, v)) };
    const sent: ApiRequest[] = [];
    const transport = labTransport({
        store,
        serve: (req) => {
            sent.push(JSON.parse(JSON.stringify(req)));
            return JSON.parse(JSON.stringify(handle(state, req, { user: ACCOUNTANT, now: () => NOW })));
        },
        switchElsewhere: () => demo.switchInAnotherTab(state, ACCOUNTANT),
        clock: () => 0
    });
    const seen: ApiRequest[] = []; // every request the page sends, served or not
    const api = createApi({
        transport: async (req) => {
            seen.push(JSON.parse(JSON.stringify(req)));
            return transport(req);
        },
        generation: memoryGeneration()
    });
    let tab: string | null = null;
    const tabStore: AttemptStore = { read: () => tab, write: (v) => (tab = v) };
    const paying = operation((b: { expenseId: string; payment: ExpensePaymentInput }, key: string) => api.recordExpensePayment(b.expenseId, b.payment, key), {
        store: tabStore,
        kind: 'expense.payment',
        rules: ATTEMPT_RULES
    });
    const reloads: string[] = [];
    const shown: string[] = [];
    let guardValue: string | null = null;
    const fail = (f: Failure) =>
        handleFailure(f, {
            guard: { get: () => guardValue, set: (v) => (guardValue = v) },
            lang: 'en',
            show: (v) => shown.push(`${v.code}:${v.next}`),
            reload: () => reloads.push('reload')
        });
    const start = async () => {
        await api.listMyMemberships();
        expect((await api.selectCompany('SAMPLE-TENANT-A')).ok).toBe(true);
        const company = await api.getCompany();
        expect(company.ok).toBe(true);
        if (company.ok) paying.bind({ tenant_id: 'SAMPLE-TENANT-A', membership_id: company.data.my_membership_id ?? null, subject: EXPENSE });
        store.write(LAB_KEY, JSON.stringify({ rotate }));
    };
    const paymentPosts = () => seen.filter((r) => r.method === 'POST' && r.path === `/expenses/${EXPENSE}/payments`);
    return { state, api, paying, fail, reloads, shown, start, paymentPosts, tab: () => tab, sent };
}

describe('the payment form, answered 409 session_rotated (§4.6, §4.9)', () => {
    it('sends the payment twice at most, with the same key; the repeat gets tenant_changed; the page reloads once; nothing is recorded', async () => {
        const s = screen([`POST /expenses/${EXPENSE}/payments`]);
        await s.start();
        const before = JSON.stringify(s.state.tenants['SAMPLE-TENANT-A']);
        const r = await s.paying.run({ expenseId: EXPENSE, payment: PART });
        expect(r).toMatchObject({ ok: false, status: 409, code: 'tenant_changed' });
        const posts = s.paymentPosts();
        expect(posts.length).toBe(2); // the request, and its one repeat
        expect(posts[1].headers['Idempotency-Key']).toBe(posts[0].headers['Idempotency-Key']); // the same request
        expect(posts[1].body).toEqual(posts[0].body);
        if (r && !r.ok) s.fail(r); // the screen: after(r) → p.fail(r)
        expect(s.shown).toEqual(['tenant_changed:reload']);
        expect(s.reloads).toEqual(['reload']); // the context is taken by one reload
        expect(s.paying.state()).toBe('idle'); // neither sending did anything: nothing kept to check
        expect(s.tab()).toBeNull();
        // nothing was recorded in company A: the rotated request never reached the gateway, the repeat was refused
        const after = JSON.parse(JSON.stringify(s.state.tenants['SAMPLE-TENANT-A']));
        expect(JSON.stringify(after)).toBe(before);
    });

    it('when the repeat is rotated again: no third sending; the page reloads once', async () => {
        const s = screen([`POST /expenses/${EXPENSE}/payments`, `POST /expenses/${EXPENSE}/payments`]);
        await s.start();
        const r = await s.paying.run({ expenseId: EXPENSE, payment: PART });
        expect(r).toMatchObject({ ok: false, status: 409, code: 'session_rotated' });
        expect(s.paymentPosts().length).toBe(2);
        if (r && !r.ok) {
            expect(decide(r, { get: () => null, set: () => undefined }).next).toBe('reload');
            s.fail(r);
            s.fail(r); // a second report of the same rotation does not reload twice
        }
        expect(s.reloads).toEqual(['reload']);
        expect(s.paying.state()).toBe('idle');
    });

    it('a read answered session_rotated is repeated once too; the repeat shows the context moved on', async () => {
        const s = screen(['GET /company']);
        await s.start();
        const served = s.sent.length;
        const r = await s.api.getCompany();
        expect(s.sent.slice(served).map((q) => `${q.method} ${q.path}`)).toEqual(['GET /company']); // rotated one not served; its repeat was
        expect(r).toMatchObject({ ok: false, code: 'tenant_changed', detectedBy: 'client' });
    });
});
