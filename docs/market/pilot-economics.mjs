import { readFileSync } from 'node:fs';

const assumptionsPath = process.argv[2] ?? new URL('./pilot-economics.assumptions.json', import.meta.url);
const { pricingAed, delivery, broker, scenarios } = JSON.parse(readFileSync(assumptionsPath, 'utf8'));

function validate(group, fields) {
  for (const field of fields) {
    if (!Number.isFinite(group[field]) || group[field] < 0) {
      throw new Error(`${field} must be a finite, nonnegative number`);
    }
  }
}

validate(pricingAed, ['perConversation', 'perOffice', 'perSeat']);
validate(delivery, [
  'fxAedPerModelCurrency', 'inputTokensPerConversation', 'outputTokensPerConversation',
  'modelInputPerMillion', 'modelOutputPerMillion', 'providerBillableMessagesPerConversation',
  'providerAedPerBillableMessage', 'otherAedPerConversation', 'providerFixedAedPerOfficeMonth',
  'infraAedPerOfficeMonth', 'supportHoursPerOfficeMonth', 'supportAedPerHour',
  'onboardingHoursPerOffice', 'onboardingAedPerHour', 'onboardingRecoveryMonths',
]);
validate(broker, [
  'minutesSavedPerEligibleConversation', 'eligibleConversationShare', 'loadedAedPerHour',
  'realizedSavingsShare', 'otherAedPerOfficeMonth', 'incrementalClosedDealsPerOfficeMonth',
  'netAedPerIncrementalDeal',
]);
if (!delivery.onboardingRecoveryMonths || !delivery.fxAedPerModelCurrency) {
  throw new Error('Onboarding recovery months and model FX must be positive');
}
if (broker.eligibleConversationShare > 1 || broker.realizedSavingsShare > 1) {
  throw new Error('Broker shares must be between 0 and 1');
}

function breakEvenQuantity(fixedCost, contributionPerUnit) {
  if (fixedCost <= 0 && contributionPerUnit >= 0) return 0;
  return contributionPerUnit > 0 ? Math.ceil(fixedCost / contributionPerUnit) : null;
}

const modelAedPerConversation = delivery.fxAedPerModelCurrency * (
  delivery.inputTokensPerConversation * delivery.modelInputPerMillion
  + delivery.outputTokensPerConversation * delivery.modelOutputPerMillion
) / 1_000_000;
const providerAedPerConversation =
  delivery.providerBillableMessagesPerConversation * delivery.providerAedPerBillableMessage;
const variableAedPerConversation =
  modelAedPerConversation + providerAedPerConversation + delivery.otherAedPerConversation;
const onboardingAedPerOffice = delivery.onboardingHoursPerOffice * delivery.onboardingAedPerHour;
const supportAedPerOfficeMonth = delivery.supportHoursPerOfficeMonth * delivery.supportAedPerHour;
const recurringFixedAedPerOfficeMonth =
  delivery.providerFixedAedPerOfficeMonth + delivery.infraAedPerOfficeMonth + supportAedPerOfficeMonth;
const fixedAedPerOfficeMonth =
  recurringFixedAedPerOfficeMonth + onboardingAedPerOffice / delivery.onboardingRecoveryMonths;
const brokerAedSavedPerConversation = broker.eligibleConversationShare
  * broker.minutesSavedPerEligibleConversation / 60 * broker.loadedAedPerHour * broker.realizedSavingsShare;
const incrementalCommissionAedPerOfficeMonth =
  broker.incrementalClosedDealsPerOfficeMonth * broker.netAedPerIncrementalDeal;

const results = Object.entries(scenarios).flatMap(([scenario, inputs]) => {
  validate(inputs, ['conversationsPerOfficeMonth', 'offices', 'seatsPerOffice']);
  const { conversationsPerOfficeMonth: conversations, offices, seatsPerOffice: seats } = inputs;
  if (![conversations, offices, seats].every(Number.isSafeInteger) || !offices || !seats) {
    throw new Error(`${scenario} requires whole-number volumes and positive office and seat counts`);
  }
  const cost = fixedAedPerOfficeMonth + conversations * variableAedPerConversation;
  const firstMonthCost = recurringFixedAedPerOfficeMonth + onboardingAedPerOffice
    + conversations * variableAedPerConversation;
  const offers = [
    { basis: 'perConversation', fixedFee: 0, conversationFee: pricingAed.perConversation, billingUnits: conversations },
    { basis: 'perOffice', fixedFee: pricingAed.perOffice, conversationFee: 0, billingUnits: 1 },
    { basis: 'perSeat', fixedFee: seats * pricingAed.perSeat, conversationFee: 0, billingUnits: seats },
  ];
  return offers.map(({ basis, fixedFee, conversationFee, billingUnits }) => {
    const revenue = fixedFee + conversationFee * conversations;
    const grossProfit = revenue - cost;
    const brokerTimeSavings = brokerAedSavedPerConversation * conversations;
    const brokerCost = revenue + broker.otherAedPerOfficeMonth;
    const fixedFeeHeadroom = fixedFee - fixedAedPerOfficeMonth;
    return {
      scenario, basis, conversationsPerOfficeMonth: conversations, offices, seatsPerOffice: seats,
      modelAedPerOfficeMonth: modelAedPerConversation * conversations,
      providerAedPerOfficeMonth: delivery.providerFixedAedPerOfficeMonth + providerAedPerConversation * conversations,
      revenueAedPerOfficeMonth: revenue,
      costAedPerOfficeMonth: cost,
      grossProfitAedPerOfficeMonth: grossProfit,
      grossMarginPct: revenue > 0 ? 100 * grossProfit / revenue : null,
      grossProfitAedAllOfficesMonth: grossProfit * offices,
      firstMonthGrossProfitAedPerOfficeBeforeOnboardingRecovery: revenue - firstMonthCost,
      breakEvenPriceAedPerBillingUnit: billingUnits > 0 ? cost / billingUnits : null,
      vlmMinimumConversationsForUsageOffer: basis === 'perConversation'
        ? breakEvenQuantity(fixedAedPerOfficeMonth, conversationFee - variableAedPerConversation) : null,
      vlmMaximumConversationsForFlatOffer: basis !== 'perConversation' && fixedFeeHeadroom >= 0
        && variableAedPerConversation > 0 ? Math.floor(fixedFeeHeadroom / variableAedPerConversation) : null,
      vlmFlatOfferVolumeLimit: basis === 'perConversation' ? 'not_applicable'
        : fixedFeeHeadroom < 0 ? 'never_breaks_even' : variableAedPerConversation === 0 ? 'unbounded' : 'finite',
      brokerTimeSavingsAedPerOfficeMonth: brokerTimeSavings,
      brokerCostAedPerOfficeMonth: brokerCost,
      brokerTimeOnlyNetAedPerOfficeMonth: brokerTimeSavings - brokerCost,
      brokerBreakEvenConversationsTimeOnly: breakEvenQuantity(
        fixedFee + broker.otherAedPerOfficeMonth, brokerAedSavedPerConversation - conversationFee,
      ),
      incrementalCommissionAedPerOfficeMonth,
      brokerNetIncludingCommissionSensitivityAedPerOfficeMonth:
        brokerTimeSavings - brokerCost + incrementalCommissionAedPerOfficeMonth,
    };
  });
});

console.log(JSON.stringify({
  assumptions: { pricingAed, delivery, broker, scenarios },
  unitCosts: {
    modelAedPerConversation, providerAedPerConversation, variableAedPerConversation,
    onboardingAedPerOffice, supportAedPerOfficeMonth, fixedAedPerOfficeMonth, brokerAedSavedPerConversation,
  },
  results,
}, null, 2));
