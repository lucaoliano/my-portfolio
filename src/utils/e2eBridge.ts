// Espone moduli e Firebase ai test end-to-end. Caricato da _layout solo in sviluppo o con EXPO_PUBLIC_E2E.
import { collection, doc, setDoc, addDoc, getDoc } from 'firebase/firestore';
import { auth, db } from '../config/firebase';
import * as scalableMcp from '../services/scalableMcp';
import * as cashInterest from './cashInterest';
import * as formatters from './formatters';
import * as historyBackfill from './historyBackfill';
import * as pacCalculator from './pacCalculator';
import * as periodPerformance from './periodPerformance';
import * as portfolioHealthCheck from './portfolioHealthCheck';
import * as portfolioManager from './portfolioManager';
import * as priceAlerts from './priceAlerts';
import * as priceHistory from './priceHistory';
import * as savingsPlansRebalance from './savingsPlansRebalance';
import * as taxLossTracker from './taxLossTracker';
import * as wealthTax from './wealthTax';
import * as webauthn from './webauthn';
import * as xirr from './xirr';

(window as unknown as { __FINANCE_UTILS__?: Record<string, unknown> }).__FINANCE_UTILS__ = {
  auth,
  db,
  firestore: { collection, doc, setDoc, addDoc, getDoc },
  taxLossTracker,
  wealthTax,
  savingsPlansRebalance,
  periodPerformance,
  priceAlerts,
  xirr,
  portfolioHealthCheck,
  priceHistory,
  historyBackfill,
  portfolioManager,
  pacCalculator,
  cashInterest,
  formatters,
  webauthn,
  scalableMcp,
};
