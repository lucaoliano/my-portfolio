import { initializeApp, deleteApp } from 'firebase/app';
import { initializeAuth, connectAuthEmulator, createUserWithEmailAndPassword } from 'firebase/auth';
import {
  getFirestore,
  connectFirestoreEmulator,
  doc,
  getDoc,
  setDoc,
  terminate,
} from 'firebase/firestore';

let failures = 0;

const assert = (label: string, condition: boolean, info?: unknown) => {
  if (condition) {
    console.log(`✅ PASS: ${label}`);
  } else {
    failures++;
    console.error(`❌ FAIL: ${label}`, info ?? '');
  }
};

const expectDenied = async (label: string, op: () => Promise<unknown>) => {
  try {
    await op();
    assert(label, false, 'Expected permission-denied, succeeded instead');
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code || '';
    const msg = String(err);
    assert(label, code === 'permission-denied' || msg.includes('PERMISSION_DENIED'), { code, msg });
  }
};

const expectAllowed = async (label: string, op: () => Promise<unknown>) => {
  try {
    await op();
    assert(label, true);
  } catch (err) {
    assert(label, false, err);
  }
};

async function run() {
  console.log('--- STARTING FIRESTORE SECURITY RULES TEST SUITE ---');
  const projectId = 'demo-finance-rules-test';
  const appA = initializeApp({ projectId, apiKey: 'fake-key' }, 'userA');
  const appB = initializeApp({ projectId, apiKey: 'fake-key' }, 'userB');

  const authA = initializeAuth(appA);
  const authB = initializeAuth(appB);
  connectAuthEmulator(authA, 'http://127.0.0.1:9099', { disableWarnings: true });
  connectAuthEmulator(authB, 'http://127.0.0.1:9099', { disableWarnings: true });

  const dbA = getFirestore(appA);
  const dbB = getFirestore(appB);
  connectFirestoreEmulator(dbA, '127.0.0.1', 8080);
  connectFirestoreEmulator(dbB, '127.0.0.1', 8080);

  const ts = Date.now();
  const credA = await createUserWithEmailAndPassword(authA, `rules_a_${ts}@example.com`, 'StrongPass123!');
  const credB = await createUserWithEmailAndPassword(authB, `rules_b_${ts}@example.com`, 'StrongPass123!');
  const uidA = credA.user.uid;
  const uidB = credB.user.uid;

  // 1. Owner accesses own standard collections
  await expectAllowed('Owner can write transaction', () =>
    setDoc(doc(dbA, `portfolios/${uidA}/transactions/tx1`), { symbol: 'VWCE', quantity: 1 }),
  );
  await expectAllowed('Owner can write valid daily history doc', () =>
    setDoc(doc(dbA, `portfolios/${uidA}/history/2026-06-01`), {
      date: '2026-06-01',
      invested: 1000,
      cash: 200,
    }),
  );
  await expectDenied('Owner cannot write malformed history date id', () =>
    setDoc(doc(dbA, `portfolios/${uidA}/history/not-a-date`), {
      date: 'not-a-date',
      invested: 1000,
      cash: 200,
    }),
  );

  // 2. Private credentials vault is strictly unreachable by owner & others
  await expectDenied('Owner cannot read private integration credentials', () =>
    getDoc(doc(dbA, `portfolios/${uidA}/private/integration_scalable`)),
  );
  await expectDenied('Owner cannot write private integration credentials', () =>
    setDoc(doc(dbA, `portfolios/${uidA}/private/integration_scalable`), { apiToken: 'hacked' }),
  );
  await expectDenied('Owner cannot read pending auth state', () =>
    getDoc(doc(dbA, `portfolios/${uidA}/private/scalable_device_auth_pending`)),
  );
  await expectDenied('Owner cannot read legacy pending auth doc in settings', () =>
    getDoc(doc(dbA, `portfolios/${uidA}/settings/scalable_device_auth_pending`)),
  );
  await expectDenied('Owner cannot write legacy pending auth doc in settings', () =>
    setDoc(doc(dbA, `portfolios/${uidA}/settings/scalable_device_auth_pending`), { deviceCode: 'x' }),
  );

  // 3. integration_scalable allows only client preferences, never tokens or simulated status
  await expectAllowed('Owner can save client preferences in integration_scalable', () =>
    setDoc(
      doc(dbA, `portfolios/${uidA}/settings/integration_scalable`),
      { autoSync: true, includeCashInTotal: false, selectedPortfolioId: 'p1', syncPortfolioGroups: true },
      { merge: true },
    ),
  );
  await expectDenied('Owner cannot forge apiToken in integration_scalable', () =>
    setDoc(
      doc(dbA, `portfolios/${uidA}/settings/integration_scalable`),
      { apiToken: 'stolen-or-forged' },
      { merge: true },
    ),
  );
  await expectDenied('Owner cannot forge status=connected in integration_scalable', () =>
    setDoc(
      doc(dbA, `portfolios/${uidA}/settings/integration_scalable`),
      { status: 'connected', enabled: true },
      { merge: true },
    ),
  );

  // 4. Cross-user isolation
  await expectDenied('User B cannot read User A transactions', () =>
    getDoc(doc(dbB, `portfolios/${uidA}/transactions/tx1`)),
  );
  await expectDenied('User B cannot write User A preferences', () =>
    setDoc(doc(dbB, `portfolios/${uidA}/settings/preferences`), { theme: 'dark' }),
  );
  await expectAllowed('User B can write own preferences', () =>
    setDoc(doc(dbB, `portfolios/${uidB}/settings/preferences`), { theme: 'dark' }),
  );

  await terminate(dbA);
  await terminate(dbB);
  await deleteApp(appA);
  await deleteApp(appB);

  console.log('\n=========================================');
  if (failures === 0) {
    console.log('🎉 ALL FIRESTORE SECURITY RULES TESTS PASSED!');
    process.exit(0);
  } else {
    console.error(`💥 ${failures} FIRESTORE RULES TEST(S) FAILED!`);
    process.exit(1);
  }
}

run().catch((err) => {
  console.error('FATAL ERROR IN FIRESTORE RULES TESTS:', err);
  process.exit(1);
});
