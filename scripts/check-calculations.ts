// Verifiche del calcolo fiscale e dei numeri: npm run test:calc
import { parseLocalNumber, formatInputNumber, formatNumber, formatQuantity, formatWhen, whenWithPreposition } from '../src/utils/formatters';
import { scalableSessionEnd } from '../src/utils/scalableSession';
import { computeTaxReportFromTransactions as c, classifyTaxTreatment as k, computeTaxReportsByBroker as b } from '../src/utils/taxLossTracker';
import { Transaction, ScalablePriceAlert } from '../src/types';
import { calculateAlertStatus } from '../src/utils/priceAlerts';
import { activeMonthlyTotal, monthlyEquivalent } from '../src/utils/savingsPlans';
import { calculateCashYield } from '../src/utils/cashInterest';
import { calculatePosition, calculatePortfolioAggregation, positionDailyChange } from '../src/utils/portfolioAggregator';
import { calculateTransactionsXIRR, calculateXIRR } from '../src/utils/xirr';
import { YahooQuote } from '../src/services/yahooFinance';
import { buildBackfill, backfillSymbols, buildDailyBackfill, missingWeekdays } from '../src/utils/historyBackfill';
import { computePeriodPerformance, periodStart } from '../src/utils/periodPerformance';
import { withoutAccountTransfers } from '../src/utils/accountTransfers';
import { computeRealizedGains, realizedAt, realizedForHistory } from '../src/utils/realizedGains';
import { estimateWealthTax } from '../src/utils/wealthTax';
import { bucketCandles, scaleCandles } from '../src/utils/candlesticks';
import { calculateNetWorth, netWorthExplanation } from '../src/utils/netWorth';
import { isPeriodInProgress, monthYear, performanceLabel, scalableOtherAccountsTotal } from '../src/utils/scalableInsights';
let fails = 0;
const eq = (label: string, got: unknown, exp: unknown) => { const ok = JSON.stringify(got) === JSON.stringify(exp); if (!ok) fails++; console.log(ok ? 'OK  ' : 'FAIL', label, ok ? '' : `got ${JSON.stringify(got)} exp ${JSON.stringify(exp)}`); };
const tx = (o: Partial<Transaction>): Transaction => ({ symbol: 'X', name: 'Acme SpA', quantity: 1, purchasePrice: 1, date: '2025-01-01', type: 'BUY', ...o });
// Rendimenti per periodo e conti Wealth/previdenza
eq('period labels', [performanceLabel({year:2025,percent:1},'yearly'), performanceLabel({year:2025,period:2,percent:1},'quarterly'), performanceLabel({year:2025,period:12,percent:1},'monthly')], ['2025','2° trim. 2025','Dicembre 2025']);
const dec = new Date(2026, 11, 24);
eq('period in progress', [isPeriodInProgress({year:2026,percent:1},'yearly',dec), isPeriodInProgress({year:2026,period:4,percent:1},'quarterly',dec), isPeriodInProgress({year:2026,period:11,percent:1},'monthly',dec), isPeriodInProgress({year:2025,period:12,percent:1},'monthly',dec)], [true,true,false,false]);
eq('month year', [monthYear('2045-06'), monthYear('2045-13')], ['giugno 2045','2045-13']);
eq('other accounts total', scalableOtherAccountsTotal({ wealthPortfolios:[{id:'w',name:'W',valuation:100.5},{id:'x',name:'X'}], retirementAccounts:[{id:'r',name:'R',valuation:50,currency:'EUR'},{id:'s',name:'S',valuation:9,currency:'USD'}] }), 150.5);
// PMC
let r = c([tx({quantity:10,purchasePrice:100,date:'2025-01-01'}),tx({quantity:10,purchasePrice:200,date:'2025-02-01'}),tx({type:'SELL',quantity:10,purchasePrice:150,date:'2025-03-01'})], 2026);
eq('PMC gain 0', r.realizedTrades[0].realizedGainOrLoss, 0);
// fees
r = c([tx({quantity:10,purchasePrice:100,fee:5}),tx({type:'SELL',quantity:10,purchasePrice:100,fee:5,date:'2025-06-01'})], 2026);
eq('fees loss -10', r.realizedTrades[0].realizedGainOrLoss, -10);
// FX
r = c([tx({symbol:'AAPL',name:'Apple',currency:'USD',fxRate:1/1.1,quantity:10,purchasePrice:150}),tx({symbol:'AAPL',name:'Apple',currency:'USD',fxRate:1,type:'SELL',quantity:10,purchasePrice:150,date:'2025-05-01'})], 2026);
eq('FX gain 136.36', r.realizedTrades[0].realizedGainOrLoss, 136.36);
r = c([tx({currency:'USD',quantity:1,purchasePrice:10}),tx({currency:'USD',type:'SELL',quantity:1,purchasePrice:12,date:'2025-05-01'})], 2026);
eq('FX missing excluded', r.excludedTrades!.map(e=>e.reason), ['fx']);
// uncovered
r = c([tx({type:'SELL',quantity:10,purchasePrice:100})], 2026);
eq('uncovered excluded', [r.realizedTrades.length, r.excludedTrades![0].reason], [0,'uncovered']);
// same-day buy then sell
r = c([tx({type:'SELL',quantity:1,purchasePrice:12,date:'2025-05-01T15:00:00Z'}),tx({quantity:1,purchasePrice:10,date:'2025-05-01T09:00:00Z'})], 2026);
eq('same day order', r.realizedTrades[0]?.realizedGainOrLoss, 2);
// ETF classification
eq('Netflix not ETF', k({name:'Netflix, Inc.',symbol:'NFLX'}), 'diversi');
eq('iShares Core MSCI World IE -> capitale', k({name:'iShares Core MSCI World',symbol:'IE00B4L5Y983',isin:'IE00B4L5Y983'}), 'capitale');
eq('Physical Gold ETC -> diversi', k({name:'iShares Physical Gold ETC',symbol:'IE00B4ND3602',isin:'IE00B4ND3602'}), 'diversi');
eq('Gold by class -> diversi', k({name:'Amundi Physical Gold',symbol:'FR0013416716',isin:'FR0013416716'},{category:'Materie prime'}), 'diversi');
eq('Scalable type ETF', k({name:'Invesco Global Active ESG Equity (Acc)',symbol:'IE00BJQRDN15'},{instrumentType:'ETF'}), 'capitale');
eq('BTP -> stato', k({name:'BTP Italia 2030',symbol:'IT0005'},{category:'Obbligazioni'}), 'stato');
// expiry + compensation, used expired bucket
r = c([tx({quantity:1,purchasePrice:2000,date:'2020-01-01'}),tx({type:'SELL',quantity:1,purchasePrice:1000,date:'2020-06-01'}),
       tx({symbol:'Y',quantity:1,purchasePrice:1000,date:'2021-01-01'}),tx({symbol:'Y',type:'SELL',quantity:1,purchasePrice:2000,date:'2021-06-01'})], 2026);
eq('expired but used -> COMPENSATED', r.buckets.map(x=>x.status), ['COMPENSATED']);
// date-based: gain before loss same year
r = c([tx({symbol:'G',quantity:1,purchasePrice:100,date:'2024-01-01'}),tx({symbol:'G',type:'SELL',quantity:1,purchasePrice:600,date:'2025-02-01'}),
       tx({symbol:'L',quantity:1,purchasePrice:600,date:'2024-01-01'}),tx({symbol:'L',type:'SELL',quantity:1,purchasePrice:100,date:'2025-11-01'})], 2026);
eq('gain before loss not compensated', [r.buckets[0].remainingAmount, r.totalActiveLosses], [500,500]);
// ETF gain does not compensate
r = c([tx({symbol:'L',quantity:1,purchasePrice:600}),tx({symbol:'L',type:'SELL',quantity:1,purchasePrice:100,date:'2025-02-01'}),
       tx({symbol:'IE00B4L5Y983',isin:'IE00B4L5Y983',name:'iShares Core MSCI World',quantity:1,purchasePrice:100}),tx({symbol:'IE00B4L5Y983',isin:'IE00B4L5Y983',name:'iShares Core MSCI World',type:'SELL',quantity:1,purchasePrice:400,date:'2025-06-01'})], 2025);
eq('ETF gain no compensation', [r.totalActiveLosses, r.fundGainsCurrentYear, r.realizedGainsCurrentYear], [500,300,0]);
// expiring this year
r = c([tx({quantity:1,purchasePrice:600,date:'2022-01-01'}),tx({type:'SELL',quantity:1,purchasePrice:100,date:'2022-02-01'})], 2026);
eq('expiring 2026', [r.lossesExpiringThisYear, r.buckets[0].isExpiringThisYear], [500,true]);
r = c([tx({quantity:1,purchasePrice:600,date:'2019-01-01'}),tx({type:'SELL',quantity:1,purchasePrice:100,date:'2019-02-01'})], 2026);
eq('expired excluded from total', [r.totalActiveLosses, r.buckets[0].status], [0,'EXPIRED']);
// broker split
const br = b([tx({source:'scalable_mcp',quantity:1,purchasePrice:600}),tx({source:'scalable_mcp',type:'SELL',quantity:1,purchasePrice:100,date:'2025-02-01'}),
  tx({symbol:'M',quantity:1,purchasePrice:100}),tx({symbol:'M',type:'SELL',quantity:1,purchasePrice:600,date:'2025-03-01'})], {}, 2026);
eq('broker split: manual gain does not use scalable losses', br.map(x=>[x.brokerId,x.report.totalActiveLosses]), [['scalable',500],['manual',0]]);
// govt bond weights
r = c([tx({name:'BTP 2030',quantity:1,purchasePrice:1000}),tx({name:'BTP 2030',type:'SELL',quantity:1,purchasePrice:900,date:'2025-02-01'})], 2026, {X:{category:'Obbligazioni'}});
eq('BTP loss at 48.08%', r.totalActiveLosses, 48.08);
const numberCases: [string, number][] = [["1.234,56",1234.56],["150,5",150.5],["150.50",150.5],["1 234,56",1234.56],["1.234.567",1234567],["12abc",NaN],["1,2,3",NaN],["0,4567",0.4567],["",NaN]];
for (const [i, e] of numberCases) { const r = parseLocalNumber(i); eq(`parse ${JSON.stringify(i)}`, Number.isNaN(e) ? Number.isNaN(r) : r === e, true); }
eq('formatInputNumber keeps decimals', [formatInputNumber(0.4567), formatInputNumber(10), formatInputNumber(0.0049)], ['0,4567', '10', '0,0049']);
eq('formatQuantity strips float noise and keeps decimals', [formatQuantity(8.844000000000001), formatQuantity(4), formatQuantity(0.0049), formatQuantity(NaN)].map(s => s.replace('.', ',')), ['8,844', '4', '0,0049', '0']);

// Avvisi di prezzo
const alert = (o: Partial<ScalablePriceAlert>): ScalablePriceAlert => ({ id: 'a', symbol: 'X', name: 'X', targetPrice: 95, direction: 'BELOW', status: 'ACTIVE', ...o });
eq('alert BELOW distance', calculateAlertStatus(alert({}), 100).distanceDescription, `Serve un calo del ${formatNumber(5)}%`);
eq('alert ABOVE distance', calculateAlertStatus(alert({ direction: 'ABOVE', targetPrice: 105 }), 100).distanceDescription, `Serve un rialzo del ${formatNumber(5)}%`);
eq('alert disabled never triggered', calculateAlertStatus(alert({ status: 'DISABLED', direction: 'ABOVE', targetPrice: 100 }), 120).isTriggered, false);
eq('alert triggered below', calculateAlertStatus(alert({}), 90).isTriggered, true);
eq('alert price formatting', calculateAlertStatus(alert({ targetPrice: 115 }), 100).targetPriceFormatted, `€${formatNumber(115)}`);
// Piani di accumulo
eq('quarterly monthly equivalent', monthlyEquivalent({ amount: 300, frequency: 'quarterly' }), 100);
eq('active total skips paused', activeMonthlyTotal([
  { id: '1', symbol: 'A', name: 'A', amount: 100, frequency: 'monthly', dayOfMonth: 1, nextExecutionDate: '', status: 'ACTIVE' },
  { id: '2', symbol: 'B', name: 'B', amount: 300, frequency: 'quarterly', dayOfMonth: 1, nextExecutionDate: '', status: 'ACTIVE' },
  { id: '3', symbol: 'C', name: 'C', amount: 50, frequency: 'monthly', dayOfMonth: 1, nextExecutionDate: '', status: 'PAUSED' },
]), 200);
// Liquidità con tetto Prime+
eq('cash cap applied', Math.round(calculateCashYield(150000, 4, 0.26, 100000).annualGross), 4000);

// Posizione a costo medio ponderato
let pos = calculatePosition([tx({quantity:10,purchasePrice:100,date:'2025-01-01'}),tx({quantity:10,purchasePrice:200,date:'2025-02-01'}),tx({type:'SELL',quantity:10,purchasePrice:150,date:'2025-03-01'})]);
eq('position avg price after partial sell', [pos.totalQuantity, pos.averagePrice, pos.totalInvested], [10, 150, 1500]);
pos = calculatePosition([tx({quantity:5,purchasePrice:10}),tx({type:'SELL',quantity:5,purchasePrice:12,date:'2025-02-01'})]);
eq('position closed', [pos.totalQuantity, pos.totalInvested], [0, 0]);
pos = calculatePosition([tx({quantity:4.844000000000001,purchasePrice:103.22}),tx({quantity:4,purchasePrice:106})]);
eq('position fractional float rounded', pos.totalQuantity, 8.844);
pos = calculatePosition([tx({currency:'USD',fxRate:0.9,quantity:10,purchasePrice:100})]);
eq('position cost in EUR with fx', pos.totalInvestedEur, 900);
eq('position cost in EUR unknown without fx', calculatePosition([tx({currency:'USD',quantity:1,purchasePrice:100})]).totalInvestedEur, null);

// XIRR: +10% in esattamente un anno
const x = calculateXIRR([{ date: '2024-01-01', amount: -1000 }, { date: '2024-12-31', amount: 1100 }]);
eq('xirr 10% one year', x !== null ? Math.round(x * 1000) / 10 : null, 10);
const xt = calculateTransactionsXIRR([tx({quantity:10,purchasePrice:100,date:'2024-01-01'})], 1100, new Date('2024-12-31T00:00:00Z'));
eq('transactions xirr', xt.annualizedPercent !== null ? Math.round(xt.annualizedPercent) : null, 10);
eq('xirr no transactions', calculateTransactionsXIRR([], 0).annualizedPercent, null);

// Valutazione del portafoglio: cambio, prezzo mancante, effetto cambio
const q = (symbol: string, price: number, currency = 'EUR'): YahooQuote => ({ symbol, shortName: symbol, longName: symbol, regularMarketPrice: price, regularMarketChange: 0, regularMarketChangePercent: 0, currency, source: 'yahoo', hasDailyChange: false });
const agg = calculatePortfolioAggregation(
  [
    tx({symbol:'AAPL',name:'Apple',currency:'USD',fxRate:0.9,quantity:10,purchasePrice:100,groups:['G']}),
    tx({symbol:'ENI',name:'Eni',quantity:100,purchasePrice:10,groups:['G']}),
    tx({symbol:'NOP',name:'Senza prezzo',quantity:1,purchasePrice:50,groups:['G']}),
  ],
  { AAPL: q('AAPL', 120, 'USD'), ENI: q('ENI', 12) },
  {},
  { groups: ['G'], defaultGroup: 'G' } as never,
  { USD: 0.8 }
);
const apple = agg.globalAssets.find(a => a.symbol === 'AAPL')!;
eq('foreign value in EUR', apple.valueInBase, 960);
eq('foreign P/L in EUR and FX effect', [Math.round(apple.profitOrLossEur! * 100) / 100, Math.round(apple.fxEffectEur! * 100) / 100], [60, -120]);
eq('missing price flagged', agg.missingPriceSymbols, ['NOP']);
eq('global total in EUR', Math.round(agg.globalTotalValue * 100) / 100, 960 + 1200 + 50);

// Ricostruzione dello storico
const bfTx = [tx({symbol:'ENI',quantity:10,purchasePrice:10,date:'2025-01-02'}), tx({symbol:'AAPL',currency:'USD',fxRate:0.9,quantity:1,purchasePrice:100,date:'2025-01-02'})];
eq('backfill symbols include fx', backfillSymbols(bfTx).sort(), ['AAPL','ENI','USDEUR=X']);
const bf = buildBackfill(bfTx, {
  ENI: { currency: 'EUR', points: [{ date: '2025-01-06', close: 11 }, { date: '2025-01-13', close: 12 }] },
  AAPL: { currency: 'USD', points: [{ date: '2025-01-06', close: 110 }] },
  'USDEUR=X': { currency: 'EUR', points: [{ date: '2025-01-06', close: 0.8 }] },
}, '2025-01-20');
eq('backfill weekly dates (no point before the first close)', bf.map(p => p.date), ['2025-01-10', '2025-01-17']);
const lastBf = bf[bf.length - 1];
eq('backfill last point value', lastBf ? [lastBf.invested, lastBf.costBasis, lastBf.complete] : null, [10 * 12 + 110 * 0.8, 100 + 90, true]);

// Rendimento per periodo (TWR)
const ser = (pts: [string, number][], currency = 'EUR') => ({ currency, points: pts.map(([date, close]) => ({ date, close })) });
// Posseduto dall'inizio, nessun movimento: +10%
let pp = computePeriodPerformance([tx({symbol:'A',quantity:10,purchasePrice:90,date:'2024-01-01'})], { A: ser([['2025-01-01',100],['2025-02-01',110]]) }, { A: 110 }, '2025-01-01', '2025-02-01');
eq('period simple', pp && [Math.round(pp.gain*100)/100, Math.round(pp.percent!*100)/100], [100, 10]);
// Versamento a metà periodo a prezzo invariato: la % resta del 10%, il guadagno cresce col nuovo capitale
pp = computePeriodPerformance([tx({symbol:'A',quantity:10,purchasePrice:90,date:'2024-01-01'}), tx({symbol:'A',quantity:10,purchasePrice:100,date:'2025-01-15'})],
  { A: ser([['2025-01-01',100],['2025-01-15',100],['2025-02-01',110]]) }, { A: 110 }, '2025-01-01', '2025-02-01');
eq('period TWR ignores deposits', pp && [Math.round(pp.gain*100)/100, Math.round(pp.percent!*100)/100], [200, 10]);
// Calo del 50% poi versamento grosso e risalita del 10%: TWR -45%, guadagno positivo
pp = computePeriodPerformance([tx({symbol:'A',quantity:1,purchasePrice:100,date:'2024-01-01'}), tx({symbol:'A',quantity:20,purchasePrice:50,date:'2025-01-15'})],
  { A: ser([['2025-01-01',100],['2025-01-15',50],['2025-02-01',55]]) }, { A: 55 }, '2025-01-01', '2025-02-01');
eq('period on capital with deposit', pp && Math.round(pp.percentOnCapital! * 100) / 100, 5);
eq('period TWR vs money gain', pp && [Math.round(pp.gain*100)/100, Math.round(pp.percent!*100)/100], [55*21 - 100 - 1000, -45]);
// Titolo senza prezzi storici: fuori dal calcolo e contato
pp = computePeriodPerformance([tx({symbol:'A',quantity:1,purchasePrice:100,date:'2024-01-01'}), tx({symbol:'B',quantity:1,purchasePrice:100,date:'2024-01-01'})],
  { A: ser([['2025-01-01',100]]) }, { A: 100, B: 100 }, '2025-01-01', '2025-02-01');
eq('period coverage', pp?.coverage, { withData: 1, total: 2 });
// Prezzo Scalable diverso dalla borsa Yahoo: si usa la variazione, non il livello
pp = computePeriodPerformance([tx({symbol:'IE00X',isin:'IE00X',source:'scalable_mcp',quantity:10,purchasePrice:90,date:'2024-01-01'})],
  { IE00X: ser([['2025-01-01',50],['2025-02-01',55]]) }, { IE00X: 110 }, '2025-01-01', '2025-02-01');
eq('period scales Yahoo venue to Scalable price', pp && Math.round(pp.percent!*100)/100, 10);
// Titolo in dollari: conta anche il cambio (prezzo +10%, dollaro -10% → -1%)
pp = computePeriodPerformance([tx({symbol:'AAPL',currency:'USD',quantity:10,purchasePrice:100,date:'2024-01-01'})],
  { AAPL: ser([['2025-01-01',100],['2025-02-01',110]], 'USD'), 'USDEUR=X': ser([['2025-01-01',1],['2025-02-01',0.9]]) }, { AAPL: 99 }, '2025-01-01', '2025-02-01');
eq('period foreign includes FX', pp && Math.round(pp.percent!*100)/100, -1);

// Giorni mancanti: solo feriali e non già registrati (2025-03-07 è venerdì)
eq('missing weekdays', missingWeekdays(new Set(['2025-03-04']), '2025-03-03', '2025-03-10'), ['2025-03-03', '2025-03-05', '2025-03-06', '2025-03-07', '2025-03-10']);
// Ricostruzione giornaliera: riportata al prezzo attuale (Yahoo 50→55, Scalable ora 110), giorno senza chiusura saltato
const dbf = buildDailyBackfill([tx({symbol:'IE00X',isin:'IE00X',source:'scalable_mcp',quantity:10,purchasePrice:90,date:'2025-01-01'})],
  { IE00X: ser([['2025-03-03',50],['2025-03-05',55]]) }, ['2025-03-03', '2025-03-04', '2025-03-05'], { IE00X: 110 });
eq('daily backfill scaled, holiday skipped', dbf.map(p => [p.date, p.invested, p.costBasis]), [['2025-03-03', 1000, 900], ['2025-03-05', 1100, 900]]);
// Un titolo senza prezzi non cancella il giorno: resta fuori da valore e costo, il punto è incompleto
const dbf2 = buildDailyBackfill([tx({symbol:'A',quantity:10,purchasePrice:90,date:'2025-01-01'}), tx({symbol:'NOPE',quantity:5,purchasePrice:100,date:'2025-01-01'})],
  { A: ser([['2025-03-03',100]]) }, ['2025-03-03']);
eq('daily backfill keeps incomplete day', dbf2.map(p => [p.invested, p.costBasis, p.complete]), [[1000, 900, false]]);
// Ancoraggio: Yahoo quota un'altra borsa (50 il giorno dell'acquisto, 60 oggi) che non segue il prezzo del broker
// (pagato 100, ora 115). Il giorno dell'acquisto il guadagno è zero e oggi coincide con quello reale.
const anc = buildDailyBackfill([tx({symbol:'IE00Y',isin:'IE00Y',source:'scalable_mcp',quantity:10,purchasePrice:100,date:'2026-01-15'})],
  { IE00Y: ser([['2026-01-15',50],['2026-10-12',60]]) }, ['2026-01-15', '2026-10-12'], { IE00Y: 115 }, '2026-10-12');
eq('backfill anchored to purchase and current price', anc.map(p => [p.date, p.invested, p.costBasis]), [['2026-01-15', 1000, 1000], ['2026-10-12', 1150, 1000]]);
eq('YTD start', periodStart('YTD', new Date(2026, 9, 12)), '2025-12-31');
eq('1M start', periodStart('1M', new Date(2026, 9, 12)), '2026-09-12');
eq('1M start on day 31', periodStart('1M', new Date(2026, 11, 31)), '2026-11-30');
eq('1M start across year', periodStart('1M', new Date(2027, 0, 31)), '2026-12-31');
eq('1M start in March', periodStart('1M', new Date(2027, 2, 31)), '2027-02-28');
eq('1A start on Feb 29', periodStart('1A', new Date(2028, 1, 29)), '2027-02-28');
eq('ALL start', periodStart('ALL', new Date(2026, 10, 27), '2026-11-06'), '2026-11-05');
eq('MAX start', periodStart('MAX', new Date(2026, 10, 27), '2026-11-06'), '2026-11-05');
// Rendimento "Dall'inizio": due acquisti (10 a 100 il giorno 1, chiusura 110; +10 a 110 il giorno 2) e chiusura finale a 121 → TWR +21%, guadagno +€320 (2420 - 2100)
pp = computePeriodPerformance(
  [tx({ symbol: 'A', quantity: 10, purchasePrice: 100, date: '2026-11-06' }), tx({ symbol: 'A', quantity: 10, purchasePrice: 110, date: '2026-11-25' })],
  { A: ser([['2026-11-06', 110], ['2026-11-25', 110]]) },
  { A: 121 },
  periodStart('ALL', new Date(2026, 10, 27), '2026-11-06'),
  '2026-11-27'
);
eq('period ALL TWR and gain', pp && [Math.round(pp.gain), Math.round(pp.percent! * 100) / 100], [320, 21]);
eq('period ALL on capital', pp && Math.round(pp.percentOnCapital! * 100) / 100, 15.24);
// Bollo / IVAFE: 0,2% sul valore al 31/12, in proporzione ai giorni
const r2 = (n: number) => Math.round(n * 100) / 100;
let wt = estimateWealthTax([tx({symbol:'A',quantity:100,purchasePrice:90,date:'2024-05-01'})], 2025, () => 100);
eq('wealth tax full year', [r2(wt.total), wt.lines[0].days], [20, 365]);
// Comprato il 2 luglio 2025: 183 giorni su 365
wt = estimateWealthTax([tx({symbol:'A',quantity:100,purchasePrice:90,date:'2025-07-02'})], 2025, () => 100);
eq('wealth tax pro rata', [wt.lines[0].days, r2(wt.total)], [183, r2(10000 * 0.002 * 183 / 365)]);
// Venduto tutto il 31 marzo 2025 a 120: paga sul controvalore per 90 giorni; nessun prezzo di fine anno richiesto
wt = estimateWealthTax([tx({symbol:'A',quantity:100,purchasePrice:90,date:'2024-05-01'}), tx({symbol:'A',type:'SELL',quantity:100,purchasePrice:120,date:'2025-03-31'})], 2025, () => null);
eq('wealth tax closed position', [wt.lines[0].days, r2(wt.total), wt.missing], [90, r2(12000 * 0.002 * 90 / 365), []]);
// Liquidità: €34,20 solo sopra €5.000; titolo senza prezzo escluso e segnalato
wt = estimateWealthTax([tx({symbol:'B',name:'Beta',quantity:1,purchasePrice:10,date:'2024-01-01'})], 2025, () => null, 6000);
eq('wealth tax cash and missing', [wt.total, wt.missing], [34.2, ['Beta']]);
eq('wealth tax cash under threshold', estimateWealthTax([], 2025, () => null, 4000).total, 0);
// Candlesticks: Scalable non viene riscalato; Yahoo viene allineato al prezzo attuale mantenendo OHLC; bucketing preserva O/H/L/C
const sampleCandles = [
  { time: '2026-01-01T00:00:00Z', endTime: '2026-01-01T23:59:00Z', open: 10, high: 14, low: 9, close: 12 },
  { time: '2026-01-02T00:00:00Z', endTime: '2026-01-02T23:59:00Z', open: 12, high: 16, low: 11, close: 15 },
  { time: '2026-01-03T00:00:00Z', endTime: '2026-01-03T23:59:00Z', open: 15, high: 15, low: 10, close: 11 },
  { time: '2026-01-04T00:00:00Z', endTime: '2026-01-04T23:59:00Z', open: 11, high: 20, low: 11, close: 18 },
];
eq('candlesticks scalable untouched', scaleCandles(sampleCandles, 36, 'scalable')[3].close, 18);
eq('candlesticks yahoo scaled', scaleCandles(sampleCandles, 36, 'yahoo').map(bar => bar.close), [24, 30, 22, 36]);
eq(
  'candlesticks bucketing preserves OHLC',
  bucketCandles(sampleCandles, 2),
  [
    { time: '2026-01-01T00:00:00Z', endTime: '2026-01-02T23:59:00Z', open: 10, high: 16, low: 9, close: 15 },
    { time: '2026-01-03T00:00:00Z', endTime: '2026-01-04T23:59:00Z', open: 15, high: 20, low: 10, close: 18 },
  ]
);
// Scalable dailyChangeEstimated: true solo se la variazione viene stimata via Yahoo
const scNativeAgg = calculatePortfolioAggregation(
  [tx({ symbol: 'IE00X', isin: 'IE00X', source: 'scalable_mcp', quantity: 2, purchasePrice: 90 })],
  {
    IE00X: {
      symbol: 'IE00X', shortName: 'X', longName: 'X', regularMarketPrice: 100,
      regularMarketChange: -2, regularMarketChangePercent: -1.96, currency: 'EUR',
      source: 'scalable', hasDailyChange: true, dailyChangeSource: 'scalable',
    },
  },
  {},
  null
);
eq('scalable native daily not estimated', [scNativeAgg.globalDailyEstimated, scNativeAgg.globalDailyChange], [false, -4]);
const scYahooAgg = calculatePortfolioAggregation(
  [tx({ symbol: 'IE00X', isin: 'IE00X', source: 'scalable_mcp', quantity: 2, purchasePrice: 90 })],
  {
    IE00X: {
      symbol: 'IE00X', shortName: 'X', longName: 'X', regularMarketPrice: 100,
      regularMarketChange: -2, regularMarketChangePercent: -1.96, currency: 'EUR',
      source: 'scalable', hasDailyChange: true, dailyChangeSource: 'yahoo',
    },
  },
  {},
  null
);
eq('scalable yahoo fallback daily marked estimated', [scYahooAgg.globalDailyEstimated, scYahooAgg.globalDailyChange], [true, -4]);
// Patrimonio totale: cashBalance comprende già Overnight, i conti separati si sommano una volta sola
const nw = calculateNetWorth(1000, {
  cashBalance: 500, fixedTermBalance: 250,
  wealthPortfolios: [{ id: 'w', name: 'W', valuation: 150 }],
  retirementAccounts: [{ id: 'r', name: 'R', valuation: 100, currency: 'EUR' }],
});
eq('net worth total', [nw.total, nw.visible, nw.notes], [2000, true, []]);
eq('net worth composition', nw.parts.map(p => [p.key, p.value, p.percent]), [['securities', 1000, 50], ['cash', 500, 25], ['fixedTerm', 250, 12.5], ['wealth', 150, 7.5], ['retirement', 100, 5]]);
const nwOnly = calculateNetWorth(1000, { cashBalance: 0 });
eq('net worth hidden with securities only', [nwOnly.visible, nwOnly.parts.length], [false, 1]);
const nwGaps = calculateNetWorth(1000, {
  wealthPortfolios: [{ id: 'w', name: 'Portafoglio W' }],
  retirementAccounts: [{ id: 's', name: 'Estero', valuation: 9, currency: 'USD' }, { id: 'o', name: 'Nuovo', opening: true }],
}, 2);
eq('net worth leaves out missing and foreign values', [nwGaps.total, nwGaps.visible], [1000, false]);
eq('net worth says what is left out', nwGaps.notes, ['2 titoli senza cambio non sono compresi', 'Liquidità non disponibile', 'Portafoglio W: valore non disponibile', 'Estero: in USD, non sommato', 'Nuovo: in apertura, ancora senza saldo']);
eq('net worth explanation with cash in balance', netWorthExplanation(nw, true), 'Comprende il Bilancio totale (titoli e liquidità) più vincolati, Wealth e previdenza.');
eq('net worth explanation with cash excluded', netWorthExplanation(nw, false), 'Comprende il valore dei titoli più liquidità, vincolati, Wealth e previdenza.');
// Fine massima della sessione Scalable: 7 giorni dal login, avviso nelle ultime 24 ore
const sNow = new Date('2026-12-24T12:00:00Z');
const sEnd = (start?: string) => { const x = scalableSessionEnd(start, sNow); return x && [x.endsAt.toISOString(), x.expiringSoon]; };
eq('session 3 days left', sEnd('2026-12-20T12:00:00Z'), ['2026-12-27T12:00:00.000Z', false]);
eq('session exactly 24h left', sEnd('2026-12-18T12:00:00Z'), ['2026-12-25T12:00:00.000Z', true]);
eq('session just over 24h left', sEnd('2026-12-18T12:00:01Z'), ['2026-12-25T12:00:01.000Z', false]);
eq('session without claim', [sEnd(undefined), sEnd(''), sEnd('boh'), sEnd('2026-12-24T13:00:00Z'), sEnd('2026-12-17T12:00:00Z')], [null, null, null, null, null]);
eq('session tolerates small clock skew', sEnd('2026-12-24T12:01:00Z'), ['2026-12-31T12:01:00.000Z', false]);
const wNow = new Date(2026, 11, 24, 12, 0);
const when = (d: Date) => formatWhen(d.toISOString(), wNow);
eq('when labels', [when(new Date(2026, 11, 24, 18, 30)), when(new Date(2026, 11, 25, 9, 5)), when(new Date(2026, 11, 23, 18, 30)), when(new Date(2026, 11, 12, 18, 30)), formatWhen('boh', wNow), formatWhen(undefined, wNow)], ['oggi alle 18:30', 'domani alle 09:05', 'ieri alle 18:30', '12 dic alle 18:30', null, null]);
eq('when prepositions', [whenWithPreposition('di', 'oggi alle 18:30'), whenWithPreposition('di', '12 dic alle 18:30'), whenWithPreposition('di', '8 dic alle 18:30'), whenWithPreposition('a', '11 gen alle 18:30'), whenWithPreposition('a', '18 gen alle 18:30')], ['di oggi alle 18:30', 'del 12 dic alle 18:30', "dell'8 dic alle 18:30", "all'11 gen alle 18:30", 'al 18 gen alle 18:30']);
// Guadagni incassati: costo medio 110, 5 quote vendute a 130
const rgTx = [
  tx({symbol:'R',quantity:10,purchasePrice:100,date:'2026-01-05'}), tx({symbol:'R',quantity:10,purchasePrice:120,date:'2026-02-05'}),
  tx({symbol:'R',quantity:5,purchasePrice:130,date:'2026-03-05',type:'SELL'}),
];
const rg = computeRealizedGains(rgTx);
eq('realized gain at average cost', [rg.realized, rg.soldCost, rg.excludedSales], [100, 550, 0]);
eq('realized gain by date', [realizedAt(rg, '2026-03-04'), realizedAt(rg, '2026-03-05'), realizedAt(rg, '2026-01-01')], [0, 100, 0]);
eq('snapshot saved before the sale arrived', [realizedAt(rg, '2026-03-05', 2200), realizedAt(rg, '2026-03-05', 1650), realizedAt(rg, '2026-04-05', 2200)], [0, 100, 100]);
eq('total gain equals period gain', computePeriodPerformance(rgTx, { R: { currency: 'EUR', points: [{ date: '2026-01-05', close: 100 }, { date: '2026-02-05', close: 120 }, { date: '2026-03-05', close: 130 }] } }, { R: 140 }, '2026-01-04', '2026-04-01')?.gain, 15 * 140 - 1650 + rg.realized);
const rgPeriod = computePeriodPerformance(rgTx, { R: { currency: 'EUR', points: [{ date: '2026-01-05', close: 100 }, { date: '2026-02-05', close: 120 }, { date: '2026-03-05', close: 130 }] } }, { R: 140 }, '2026-01-04', '2026-04-01');
eq('period on capital equals total return after a sale', Math.round(rgPeriod!.percentOnCapital! * 1e6), Math.round((15 * 140 - 1650 + rg.realized) / (1650 + rg.soldCost) * 1e8));
// Passaggio di conto Scalable: vendita e riacquisto identici, senza costi (caso reale: iShares Physical Gold)
const gold = (o: Partial<Transaction>) => tx({ symbol: 'IE00B4ND3602', isin: 'IE00B4ND3602', name: 'iShares Physical Gold ETC', source: 'scalable_mcp', quantity: 46, ...o });
const goldBuy = gold({ purchasePrice: 76.96, date: '2026-01-15T10:00:00Z' });
const goldOut = gold({ type: 'SELL', purchasePrice: 67.19, date: '2026-12-12T08:00:00Z' });
const goldIn = gold({ purchasePrice: 67.19, date: '2026-12-12T08:00:00Z' });
const goldAll = [goldBuy, goldOut, goldIn];
const goldNet = withoutAccountTransfers(goldAll);
eq('transfer ignored', goldNet, [goldBuy]);
// Acquisto originale con un altro codice o in un altro portafoglio: il passaggio va ignorato lo stesso
eq('transfer ignored when bought under another symbol', withoutAccountTransfers([{ ...goldBuy, symbol: 'SGLN', isin: undefined, source: undefined }, goldOut, goldIn]).length, 1);
eq('transfer ignored when bought in another portfolio', withoutAccountTransfers([{ ...goldBuy, portfolioId: 'maria' }, goldOut, goldIn]).length, 1);
eq('transfer keeps average price', r2(calculatePosition(goldNet).averagePrice), 76.96);
const goldPeriod = computePeriodPerformance(goldNet, { IE00B4ND3602: { currency: 'EUR', points: [{ date: '2026-01-15', close: 76.96 }, { date: '2026-12-30', close: 65 }] } }, { IE00B4ND3602: 64.487 }, '2026-01-14', '2026-12-31');
eq('transfer keeps the real loss', goldPeriod && [r2(goldPeriod.gain), r2(goldPeriod.percentOnCapital!)], [-573.76, -16.21]);
eq('transfer creates no tax loss', b(goldNet, {}, 2026)[0].report.realizedTrades.length, 0);
// Restano operazioni vere: prezzo diverso, commissione, inserite a mano, altro portafoglio, altro giorno
([
  ['different price', [goldBuy, goldOut, { ...goldIn, purchasePrice: 67.25 }]],
  ['fee', [goldBuy, { ...goldOut, fee: 0.99 }, goldIn]],
  ['manual', [goldBuy, { ...goldOut, source: undefined }, goldIn]],
  ['other portfolio', [goldBuy, goldOut, { ...goldIn, portfolioId: 'maria' }]],
  ['different day', [goldBuy, goldOut, { ...goldIn, date: '2026-12-14T08:00:00Z' }]],
] as [string, Transaction[]][]).forEach(([label, list]) => eq(`real trades kept: ${label}`, withoutAccountTransfers(list).length, list.length));
// Storico: stesso guadagno (-573,62) per un giorno salvato contando il passaggio e per uno salvato dopo la correzione
const goldHistory = realizedForHistory(goldNet, {}, goldAll);
const goldGain = (costBasis: number, backfilled?: boolean) => r2(2966.54 - costBasis + goldHistory.at({ date: '2026-12-30', costBasis, backfilled }));
eq('history gain unchanged by the fix', [goldGain(3315.45), goldGain(3540.16), goldGain(3315.45, true), goldGain(3540.16, true), goldHistory.total.realized], [-573.62, -573.62, -573.62, -573.62, 0]);
const rgUsd = [tx({symbol:'U',currency:'USD',fxRate:0.9,quantity:10,purchasePrice:100,date:'2026-01-05'}), tx({symbol:'U',currency:'USD',fxRate:0.8,quantity:10,purchasePrice:120,date:'2026-02-05',type:'SELL'})];
eq('realized foreign gain uses trade-day rates', Math.round(computeRealizedGains(rgUsd).realized * 100) / 100, 60);
const rgNoFx = rgUsd.map(t => ({ ...t, fxRate: undefined }));
eq('foreign sale without any rate is left out', [computeRealizedGains(rgNoFx).realized, computeRealizedGains(rgNoFx).excludedSales], [0, 1]);
eq('foreign sale with current rate only', computeRealizedGains(rgNoFx, { USD: 0.5 }).realized, 100);

// Variazione di oggi con operazioni in giornata: chiusura precedente 100, adesso 110
const dayQuote = { regularMarketPrice: 110, regularMarketChange: 10, regularMarketChangePercent: 10, marketTime: '2026-03-05T12:00:00Z' };
const held = tx({symbol:'D',quantity:10,purchasePrice:90,date:'2026-01-05'});
const dc = (...extra: Transaction[]) => { const r = positionDailyChange([held, ...extra], dayQuote); return [r.change, Math.round(r.percent * 100) / 100]; };
eq('daily without trades', dc(), [100, 10]);
eq('daily buy counts from price paid', dc(tx({symbol:'D',quantity:10,purchasePrice:108,date:'2026-03-05'})), [120, 5.77]);
eq('daily sell stops at sale price', dc(tx({symbol:'D',quantity:5,purchasePrice:104,date:'2026-03-05',type:'SELL'})), [70, 7]);
eq('trade after the quote day does not move it', dc(tx({symbol:'D',quantity:10,purchasePrice:110,date:'2026-03-06'})), [100, 10]);
// Effetto cambio nel totale: prezzo fermo, dollaro da 0,95 a 0,85
const cents = (n: number | null) => n === null ? null : Math.round(n * 100) / 100;
const usdBuy = tx({symbol:'AAPL',currency:'USD',fxRate:0.95,quantity:10,purchasePrice:100,date:'2026-01-05',groups:['G']});
const gSet = { groups: ['G'], defaultGroup: 'G' } as never;
const fxAgg = calculatePortfolioAggregation([usdBuy], { AAPL: q('AAPL', 100, 'USD') }, {}, gSet, { USD: 0.85 });
eq('FX effect in total, group and asset', [fxAgg.globalPL, fxAgg.groupedData[0].profitOrLoss, fxAgg.globalAssets[0].profitOrLoss].map(cents), [-100, -100, -100]);
eq('FX effect in annual return', (fxAgg.globalAnnualizedReturn ?? 0) < 0, true);
const fxNoPrice = calculatePortfolioAggregation([usdBuy], {}, {}, gSet, { USD: 0.85 });
eq('without price no fake FX effect', cents(fxNoPrice.globalPL), 0);
const fxNoTradeRate = calculatePortfolioAggregation([{ ...usdBuy, fxRate: undefined }], { AAPL: q('AAPL', 100, 'USD') }, {}, gSet, { USD: 0.85 });
eq('without trade-day rate the current one is used', cents(fxNoTradeRate.globalPL), 0);

// Comprato in euro, quotato in dollari
const eurBuy = tx({symbol:'AAPL',currency:'EUR',quantity:10,purchasePrice:170,date:'2026-01-05',groups:['G']});
const mixed = calculatePortfolioAggregation([eurBuy], { AAPL: { ...q('AAPL', 200, 'USD'), regularMarketChange: 10, hasDailyChange: true } }, {}, gSet, { USD: 0.9 });
eq('quote converted to purchase currency', [mixed.globalTotalValue, mixed.globalDailyChange].map(cents), [1800, 90]);
const mixedNoRate = calculatePortfolioAggregation([eurBuy], { AAPL: q('AAPL', 200, 'USD') }, {}, gSet, {});
eq('quote without rate is not used', [mixedNoRate.globalTotalValue, mixedNoRate.missingPriceSymbols], [1700, ['AAPL']]);

// Rendimento annuo con una posizione chiusa in perdita
const annualAgg = calculatePortfolioAggregation([
  tx({symbol:'X',quantity:10,purchasePrice:100,date:'2025-01-05',groups:['G']}),
  tx({symbol:'Y',quantity:10,purchasePrice:100,date:'2025-01-05',groups:['G']}),
  tx({symbol:'Y',type:'SELL',quantity:10,purchasePrice:50,date:'2025-06-05',groups:['G']}),
], { X: q('X', 110) }, {}, gSet);
eq('annual return counts closed positions', [(annualAgg.globalAnnualizedReturn ?? 0) < 0, (annualAgg.groupedData[0].annualizedReturn ?? 0) < 0], [true, true]);
eq('closed position stays out of the list', annualAgg.globalAssets.map(a => a.symbol), ['X']);

// Zainetto: a mano uno per portafoglio, Scalable uno solo anche se diviso tra portafogli
const lossOf = (over: Partial<Transaction>, loss: number) => [
  tx({symbol:'Z',quantity:1,purchasePrice:1000,date:'2026-01-05',...over}),
  tx({symbol:'Z',type:'SELL',quantity:1,purchasePrice:1000 - loss,date:'2026-02-05',...over}),
];
const people = b([
  ...lossOf({}, 100), ...lossOf({ portfolioId: 'm' }, 300),
  ...lossOf({ source: 'scalable_mcp' }, 20), ...lossOf({ source: 'scalable_mcp', portfolioId: 'm', symbol: 'W' }, 30),
], {}, 2026, { default: 'Mio', m: 'Maria' });
eq('tax buckets by person', people.map(p => [p.id, p.shortLabel, p.report.totalActiveLosses]), [['scalable', 'Scalable', 50], ['manual:default', 'Mio', 100], ['manual:m', 'Maria', 300]]);
const crossGain = b([...lossOf({}, 100), ...lossOf({ portfolioId: 'm' }, -80)], {}, 2026);
eq('a gain does not use another person losses', crossGain.map(p => p.report.totalActiveLosses), [100, 0]);
eq('single manual bucket keeps its name', b(lossOf({}, 10), {}, 2026).map(p => p.label), ['Transazioni inserite a mano']);

// Venduto del tutto nel giorno della quotazione: chiusura precedente 100, vendita a 104
const soldQuote = { ...q('S', 110), regularMarketChange: 10, regularMarketChangePercent: 10, hasDailyChange: true, marketTime: '2026-03-05T12:00:00Z' };
const soldToday = calculatePortfolioAggregation([
  tx({symbol:'S',quantity:10,purchasePrice:90,date:'2026-01-05',groups:['G']}),
  tx({symbol:'S',type:'SELL',quantity:10,purchasePrice:104,date:'2026-03-05',groups:['G']}),
  tx({symbol:'H',quantity:1,purchasePrice:1000,date:'2026-01-05',groups:['G']}),
], { S: soldQuote, H: { ...q('H', 1000), hasDailyChange: true, marketTime: '2026-03-05T12:00:00Z' } }, {}, gSet);
eq('position sold today counts in the day', [soldToday.globalDailyChange, soldToday.globalDailyChangePercent, soldToday.groupedData[0].dailyChange], [40, 2, 40]);
eq('position sold earlier does not', calculatePortfolioAggregation([
  tx({symbol:'S',quantity:10,purchasePrice:90,date:'2026-01-05',groups:['G']}), tx({symbol:'S',type:'SELL',quantity:10,purchasePrice:104,date:'2026-03-04',groups:['G']}),
], { S: soldQuote }, {}, gSet).globalDailyChange, 0);

// Bollo: vendita elencata prima dell'acquisto dello stesso giorno
const dayTrade = estimateWealthTax([tx({symbol:'T',type:'SELL',quantity:10,purchasePrice:110,date:'2026-03-05'}), tx({symbol:'T',quantity:10,purchasePrice:100,date:'2026-03-05'})], 2026, () => 100);
eq('stamp duty same-day round trip', dayTrade.lines.map(l => [l.value, l.days, l.closedOn]), [[1100, 1, '2026-03-05']]);

console.log(fails ? `${fails} FAIL` : 'ALL OK');
if (fails) process.exit(1);
