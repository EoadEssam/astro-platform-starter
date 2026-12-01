import { describe, expect, it } from 'vitest';
import { createApi, memoryGeneration } from '../src/app/api/client';
import { demo, handle, initialState, type MockState } from '../src/app/api/mock-server';
import { handleFailure, type Failure } from '../src/app/api/outcome';
import { LAB_KEY, labTransport } from '../src/app/s1/lab';
import { operation, undecided, type AttemptStore } from '../src/app/s3/operation';
import { ATTEMPT_RULES } from '../src/app/s3/forms';
import { expenseLoader } from '../src/app/s3/expense-read';
import type { ApiRequest, ExpenseCreate, ExpensePaymentInput } from '../src/app/api/types';

// The two financial forms when their POST is answered 409 session_rotated: another tab chose a company a moment before,
// which rotated the session id (contract §4.9), and nothing of the request was done. Owner decision 2026-12-01: these
// two writes are never repeated automatically (the exception to the §4.6 rule "repeat once"). The page takes the new
// context by one reload; anything to check afterwards is a read.
//
// Each test counts every request from the user's click until the failure is handled and the reloaded page holds the
// new context. The acceptance condition: one write request in all; every other request is a GET.
// The path is the screens' own (src/app/s3/screens/expenses.ts and expense.ts): operation() with ATTEMPT_RULES, the
// client, the prototype lab over the mock gateway, then the failure handled as the screen does (p.fail →
// handleFailure), then the reads the screen makes. SAMPLE data only.
const NOW = Date.parse('2026-11-26T21:00:00Z');
const ACCOUNTANT = 'SAMPLE-USER-2'; // accountant in company A: expense.write and expense.pay
const EXPENSE = 'SAMPLE-EXPENSE-A-1';
const PART: ExpensePaymentInput = { amount: '100.00', currency_code: 'AED', paid_on: '2026-11-26' };
const NEW: ExpenseCreate = {
    project_id: 'SAMPLE-PROJECT-A-1',
    category_id: 'SAMPLE-EXPCAT-A-1',
    amount: '1000.00',
    tax_amount: '50.00',
    currency_code: 'AED',
    incurred_on: '2026-11-20'
};
const line = (r: ApiRequest) => `${r.method} ${r.path}`;

// One tab: the server (mock), the tab's sessionStorage (the lab's settings, the attempts, the reload guard), and the
// requests every page of this tab sends, served or not
function tab() {
    const state: MockState = initialState();
    const kv = new Map<string, string>();
    const store = { read: (k: string) => kv.get(k) ?? null, write: (k: string, v: string | null) => (v === null ? kv.delete(k) : kv.set(k, v)) };
    const transport = labTransport({
        store,
        serve: (req) => JSON.parse(JSON.stringify(handle(state, req, { user: ACCOUNTANT, now: () => NOW }))),
        switchElsewhere: () => demo.switchInAnotherTab(state, ACCOUNTANT),
        clock: () => 0
    });
    const seen: ApiRequest[] = [];
    let attempts: string | null = null;
    const attemptStore: AttemptStore = { read: () => attempts, write: (v) => (attempts = v) };
    let guardValue: string | null = null;
    const shown: string[] = [];
    const reloads: string[] = [];
    // a page of this tab: its own client, holding no generation until its first answer (a reload starts a new one)
    const page = () => {
        const generation = memoryGeneration();
        const api = createApi({
            transport: async (req) => {
                seen.push(JSON.parse(JSON.stringify(req)));
                return transport(req);
            },
            generation
        });
        // as the page's runtime reports a failure (src/app/s1/runtime.ts): once this page decided to reload, a later
        // failure is neither shown nor a second reload
        let reloading = false;
        const fail = (f: Failure) => {
            if (reloading) return;
            handleFailure(f, {
                guard: { get: () => guardValue, set: (v) => (guardValue = v) },
                lang: 'en',
                show: (v) => shown.push(`${v.code}:${v.next}`),
                reload: () => {
                    reloading = true;
                    reloads.push('reload');
                }
            });
        };
        return { api, generation, fail };
    };
    return { state, store, seen, attemptStore, attempts: () => attempts, shown, reloads, page };
}

// The user works on company A; the next financial POST is answered session_rotated
async function onCompanyA(t: ReturnType<typeof tab>, rotate: string) {
    const p = t.page();
    await p.api.listMyMemberships();
    expect((await p.api.selectCompany('SAMPLE-TENANT-A')).ok).toBe(true);
    const company = await p.api.getCompany();
    if (!company.ok) throw new Error('GET /company failed');
    t.store.write(LAB_KEY, JSON.stringify({ rotate: [rotate] }));
    return { p, membership: company.data.my_membership_id ?? null };
}

// The reload: a new page reads the company first, then what the screen shows
async function reloaded(t: ReturnType<typeof tab>, reads: (api: ReturnType<ReturnType<typeof tab>['page']>['api']) => Promise<unknown>) {
    const p = t.page();
    const company = await p.api.getCompany();
    if (!company.ok) throw new Error(`the reloaded page could not read its company: ${company.code}`);
    await reads(p.api);
    return { company: company.data, generation: p.generation.get() };
}

describe('409 session_rotated on a financial write: one write request in all, then reads only', () => {
    it('POST /expenses (the new-expense form): sent once, never repeated; one reload takes the new context', async () => {
        const t = tab();
        const { p, membership } = await onCompanyA(t, 'POST /expenses');
        const creating = operation((b: ExpenseCreate, key: string) => p.api.createExpense(b, key), {
            store: t.attemptStore,
            kind: 'expense.create',
            rules: ATTEMPT_RULES
        });
        creating.bind({ tenant_id: 'SAMPLE-TENANT-A', membership_id: membership, subject: '' });
        const before = JSON.stringify(t.state.tenants['SAMPLE-TENANT-A']);
        const heldBefore = p.generation.get();
        const click = t.seen.length;

        // the click: the form's submit handler
        const r = await creating.run({ ...NEW });
        if (!r || r.ok) throw new Error('expected a failure');
        if (!undecided(r)) void 0; // refused, nothing recorded: the draft stays for correction (no request)
        p.fail(r); // once
        // the decision reloads the page once: the new page reads the company and the expenses
        expect(t.reloads).toEqual(['reload']);
        const next = await reloaded(t, (api) => api.listExpenses());

        const after = t.seen.slice(click);
        const writes = after.filter((q) => q.method !== 'GET');
        expect(writes.map(line)).toEqual(['POST /expenses']); // one write request in all
        expect(after.filter((q) => q.method === 'GET').length).toBe(after.length - 1); // everything else is a read
        expect(r).toMatchObject({ ok: false, status: 409, code: 'session_rotated' });
        expect(t.shown).toEqual(['session_rotated:reload']);
        expect(creating.state()).toBe('idle'); // nothing was done: nothing kept to check
        expect(t.attempts()).toBeNull();
        expect(JSON.stringify(t.state.tenants['SAMPLE-TENANT-A'])).toBe(before); // nothing recorded in company A
        // the reloaded page holds the context the other tab chose, not the one this page had
        expect(next.generation).not.toBe(heldBefore);
        expect(after.slice(1).map(line)).toEqual(['GET /company', 'GET /expenses']);
    });

    it('POST /expenses/{id}/payments (the payment form): sent once, never repeated; one reload takes the new context', async () => {
        const t = tab();
        const { p, membership } = await onCompanyA(t, `POST /expenses/${EXPENSE}/payments`);
        const paying = operation(
            (b: { expenseId: string; payment: ExpensePaymentInput }, key: string) => p.api.recordExpensePayment(b.expenseId, b.payment, key),
            { store: t.attemptStore, kind: 'expense.payment', rules: ATTEMPT_RULES }
        );
        paying.bind({ tenant_id: 'SAMPLE-TENANT-A', membership_id: membership, subject: EXPENSE });
        const before = JSON.stringify(t.state.tenants['SAMPLE-TENANT-A']);
        const heldBefore = p.generation.get();
        const click = t.seen.length;

        // the click: the form's submit handler, then after(r): p.fail(r) and the page read again
        const r = await paying.run({ expenseId: EXPENSE, payment: PART });
        if (!r || r.ok) throw new Error('expected a failure');
        p.fail(r);
        // the screen's own load (expense.ts: expenseLoader with fail: p.fail), each failure reported through the page
        const loadOf = (q: typeof p) =>
            expenseLoader({ api: q.api, id: EXPENSE, lookups: async () => null, fail: q.fail, draw: () => undefined, empty: () => undefined });
        await loadOf(p)(); // read under the old context: tenant_changed, not shown, no second reload
        expect(t.reloads).toEqual(['reload']);
        const next = await reloaded(t, async (api) => {
            await expenseLoader({
                api,
                id: EXPENSE,
                lookups: async () => null,
                fail: (f) => t.shown.push(`after reload ${f.code}`),
                draw: () => undefined,
                empty: () => undefined
            })();
        });

        const after = t.seen.slice(click);
        const writes = after.filter((q) => q.method !== 'GET');
        expect(writes.map(line)).toEqual([`POST /expenses/${EXPENSE}/payments`]); // one write request in all
        expect(after.filter((q) => q.method === 'GET').length).toBe(after.length - 1); // everything else is a read
        expect(r).toMatchObject({ ok: false, status: 409, code: 'session_rotated' });
        expect(t.shown).toEqual(['session_rotated:reload']); // the reloaded page's reads succeed: nothing more shown
        expect(t.reloads).toEqual(['reload']);
        expect(paying.state()).toBe('idle');
        expect(t.attempts()).toBeNull();
        expect(JSON.stringify(t.state.tenants['SAMPLE-TENANT-A'])).toBe(before); // nothing recorded in company A
        expect(next.generation).not.toBe(heldBefore);
    });

    it('a read answered session_rotated is still repeated once (§4.6); the repeat shows the context moved on', async () => {
        const t = tab();
        const { p } = await onCompanyA(t, 'GET /company');
        const click = t.seen.length;
        const r = await p.api.getCompany();
        expect(t.seen.slice(click).map(line)).toEqual(['GET /company', 'GET /company']);
        expect(r).toMatchObject({ ok: false, code: 'tenant_changed', detectedBy: 'client' });
    });
});
