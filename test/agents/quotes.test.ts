import { describe, expect, it } from 'vitest';
import { asksPaymentTerms, checkListingQuotes, unlistedPaymentTerms } from '../../src/agents/quotes.ts';
import type { Listing } from '../../src/agents/types.ts';

const marina: Listing = {
  id: 'marina', location: 'Marina', unitType: '2BHK', price: 9800, priceText: 'AED 9,800 / month',
  payment: 'Monthly: AED 9,800 | Yearly: AED 111,720 (one payment, 5% off)', images: [], data: {},
};
const downtown: Listing = {
  id: 'downtown', location: 'Downtown', unitType: 'studio', price: 4000, priceText: 'AED 4,000',
  payment: 'monthly; 4 cheques (AED 1,000 per cheque) or 3 installments; 5% deposit (AED 2,000)', images: [], data: {},
};
const jvc: Listing = {
  id: 'jvc', location: 'JVC', unitType: '1BHK', price: 60000, priceText: 'AED 60,000 / year',
  payment: 'Agency fee: AED 3,000; security deposit: AED 5,000; DEWA deposit: AED 2,000', images: [], data: {},
};
const feeRental: Listing = { id: 'fee-rental', location: 'Marina', unitType: '2BHK', price: 9800, priceText: 'AED 9,800 / month', payment: 'Agency fee: AED 3,000; security deposit: AED 5,000; DEWA deposit: AED 2,000', images: [], data: {} };
const areas = ['Marina', 'Downtown', 'JVC'];
const units = ['2BHK', 'studio', '1BHK'];
const valid = (listing: Listing, text: string) => checkListingQuotes(text, 'What does this Listing cost?', [listing], areas, units).valid;

describe('Listing quote grounding', () => {
  it.each([
    ['Can I pay a visit to the Downtown studio?', false],
    ['How can I pay a visit to the Downtown studio?', false],
    ['Can I pay in four cheques?', true],
    ['Can I pay monthly?', true],
    ['How can I pay?', true],
    // #93: "via" and "through" name a payment method too.
    ['Can I pay via crypto?', true],
    ['Can I pay through PayPal?', true],
  ])('detects a payment question in %s', (question, expected) => {
    expect(asksPaymentTerms(question)).toBe(expected);
  });

  it('requires a unique listing before quoting between otherwise identical listings', () => {
    const other = { ...marina, id: 'other-marina', price: 9900, priceText: 'AED 9,900 / month' };
    const listings = [marina, other];
    expect(checkListingQuotes('The Marina 2BHK is AED 9,900 per month.', 'What is the Marina 2BHK rent?', listings, areas, units).valid).toBe(false);
  });

  it('keeps a shortened area name tied to the matching Dubai listing', () => {
    const listings = [{ ...marina, location: 'Dubai Marina', unitType: 'studio' }, { ...downtown, location: 'Downtown Dubai' }];
    const locations = listings.map(({ location }) => location);
    const question = 'How much is the Marina studio?';
    expect(checkListingQuotes('The Downtown Dubai studio is AED 4,000 per month.', question, listings, locations, units).valid).toBe(false);
    expect(checkListingQuotes('The Dubai Marina studio is AED 9,800 per month.', question, listings, locations, units).valid).toBe(true);
  });

  it.each([
    'Ejari fee AED 4,000', 'Broker fee AED 4,000', 'Agent fee AED 4,000', 'Commission is AED 4,000',
    'Chiller fee AED 4,000', 'AED 4,000 agency fee', '4,000 agency fee', 'AED 4,000 service charge',
    'AED 4,000 DEWA deposit', '2,000 DEWA deposit', 'Chiller deposit AED 2,000', 'Pet deposit AED 2,000',
    'Electricity deposit AED 2,000', 'Water deposit 2,000', 'Key deposit AED 2,000', 'Ejari deposit 2,000',
    '4 cheques, each AED 4,000', 'Payable in 4 cheques, AED 4,000 each', '4 cheques: AED 4,000 each',
    'AED 4,000 each cheque', 'AED 1,000 per installment', '3 installments of AED 1,000',
    'AED 1,000 per cheque and AED 1,000 per installment', 'AED 4,000 per installment',
    '9,900AEDs', '9,900 month lease',
  ])('rejects an unlisted payment fact: %s', (text) => {
    expect(valid(downtown, `Downtown studio: ${text}.`)).toBe(false);
  });

  it.each([
    ['Agency fee is AED 3,000', true], ['Agency fee is AED 5,000', false], ['Agency fee is AED 2,000', false],
    ['Security deposit is AED 5,000', true], ['Deposit is AED 5,000', true], ['Deposit is AED 3,000', false],
    ['DEWA deposit is AED 2,000', true], ['DEWA deposit is AED 5,000', false], ['Security deposit is AED 2,000', false],
    ['Rent is AED 60,000 per year', true], ['Rent is AED 3,000', false], ['Rent is AED 5,000 per year', false],
    ['Agency fee is AED 5,000 and deposit is AED 5,000', false],
    ['Agency fee is AED 3,000; security deposit is AED 5,000; DEWA deposit is AED 2,000', true],
    ['No agency fee, rent is AED 4,000', false],
  ])('grounds facts to their own Listing segment: %s', (text, expected) => {
    expect(valid(jvc, `JVC 1BHK: ${text}.`)).toBe(expected);
  });

  it.each([
    ['The agency fee costs AED 9,800', false],
    ['The agency fee is AED 3,000, rent is AED 9,800', true],
    ['The agency fee is AED 9,800, rent is AED 9,800', false],
    ['The rent is AED 9,800 and the agency fee is AED 3,000', true],
    ['The deposit for DEWA is AED 5,000', false],
    ['The pet security deposit is AED 5,000', false],
  ])('keeps adjacent rent and fees distinct: %s', (text, expected) => {
    expect(valid(feeRental, `Marina 2BHK: ${text}.`)).toBe(expected);
  });

  it.each([
    ['Monthly rent is 9,800', true], ['Monthly rent is 111,720', false], ['Yearly: 111,720', true],
    ['Yearly: 9,800', false], ['Rent is 9,800 per month, yearly 111,720', true],
    ['Rent is 9,800 pcm', true], ['Rent is 111,720 per annum', true],
    ['Rent is 9,901, payable in advance', false], ['Rent is ten thousand dirhams a month', false],
    ['Rent is one hundred thousand dirhams monthly', false],
    ['Rent is four million dirhams per month', false], ['Rent is one hundred and nine thousand dirhams monthly', false],
    ['Rent is two million nine thousand dirhams monthly', false], ['Rent is 99 pm', false],
    ['Rent is 9,800/month for a 12-month lease', true], ['Rent is 9,800 a month on a 1 year lease', true],
    ['Rent is 9,900 on a 12 month lease', false], ['9,900 x 12 months', false],
    ['It is available from 1 January 2027', true], ['Viewings at 5 pm', true], ['It is on floor 12', true],
    ['It has 2 bathrooms', true], ['It is 5 minutes from the metro', true], ['Call 0501234567 to book', true],
    ['It is 1,200 sq ft', true], ['Building 7', true], ['Viewings at 17:00', true],
  ])('grounds rent while allowing unrelated numbers: %s', (text, expected) => {
    expect(valid(marina, `Marina 2BHK: ${text}.`)).toBe(expected);
  });

  it.each([
    ['Your viewing is booked for 4 December at 5 pm.', true],
    ['Your viewing is booked for 2026-12-04 at 17:00.', true],
    ['Call +971 50 123 4567 for a viewing.', true],
    ['I found 3 listings in Marina.', true],
  ])('does not treat ordinary replies as rent claims: %s', (text, expected) => {
    expect(checkListingQuotes(text, 'book a viewing', [], areas, units).valid).toBe(expected);
  });
});

describe('unlistedPaymentTerms', () => {
  const payment = 'Monthly: AED 5,600 | Yearly: AED 63,840 (one payment, 5% off)';
  const methods = 'Yearly: AED 60,000; bank transfer, cash or credit card accepted; 4 cheques';
  it.each([
    // Cheque or installment counts.
    ['Can I pay in four cheques?', payment, ['payment in four cheques']],
    ['Can I pay yearly in 4 cheques?', 'Yearly: AED 60,000 in 4 cheques', []],
    ['Can I pay in 2 cheques?', 'Yearly: AED 60,000 in 4 cheques', ['payment in 2 cheques']],
    ['How many cheques?', payment, ['payment by cheque']],
    ['Can I pay by cheque?', payment, ['payment by cheque']],
    ['Can I pay by cheque?', methods, []],
    ['Can I pay in instalments?', payment, ['payment in installments']],
    // Periods.
    ['Can I pay monthly?', payment, []],
    ['Can I pay quarterly?', payment, ['quarterly payment']],
    ['Can I pay weekly?', payment, ['weekly payment']],
    // Payment methods.
    ['Can I pay by credit card?', payment, ['payment by credit card']],
    ['Can I pay with a debit card?', payment, ['payment by debit card']],
    ['Can I pay by card?', payment, ['payment by card']],
    ['Can I pay in cash?', payment, ['payment in cash']],
    ['Can I pay by bank transfer?', payment, ['payment by bank transfer']],
    ['Can I pay by wire transfer?', payment, ['payment by bank transfer']],
    ['Can I pay by card or cash?', payment, ['payment by card', 'payment in cash']],
    ['Can I pay by credit card?', methods, []],
    ['Can I pay in cash?', methods, []],
    ['Can I pay by bank transfer?', methods, []],
    ['Can I pay upfront?', payment, []],
    ['Can I pay upfront?', 'Monthly: AED 5,600', ['upfront payment']],
    // Any other named term.
    ['Can I pay in crypto?', payment, ['payment in crypto']],
    ['Can I pay with Apple Pay for the Downtown studio?', payment, ['payment with Apple Pay']],
    ['Can I pay via crypto?', payment, ['payment via crypto']],
    ['Can I pay with apple pay?', 'Monthly: AED 5,600; Apple Pay accepted', []],
    // #93: a card type the listing does not name is not stated by another card type.
    ['Can I pay with a debit card?', methods, ['payment by debit card']],
    ['Can I pay by credit card?', 'Yearly: AED 60,000; debit card accepted', ['payment by credit card']],
    ['Can I pay with a debit card?', 'Yearly: AED 60,000; credit or debit card accepted', []],
    ['Can I pay by credit card?', 'Yearly: AED 60,000; credit or debit card accepted', []],
    ['Can I pay with a debit card?', 'Yearly: AED 60,000; cards accepted', []],
    ['Can I pay by card?', methods, []],
    // #93: a date or ordinal is when to pay, not a payment term.
    ['Can I pay by the 5th of the month?', payment, []],
    ['Can I pay by the fifth of the month?', payment, []],
    ['Can I pay on the 1st?', payment, []],
    ['Can I pay by 5 January?', payment, []],
    ['Can I pay by January 5?', payment, []],
    ['Can I pay in December?', payment, []],
    ['Can I pay by Friday?', payment, []],
    ['Can I pay by the end of the month?', payment, []],
    ['Can I pay by 2026-01-05?', payment, []],
    ['Can I pay by tomorrow?', payment, []],
    ['Can I pay by the 5th in crypto?', payment, ['payment in crypto']],
    ['Can I pay using PayPal?', 'Monthly: AED 5,600 via PayPal', []],
    ['Can I pay in AED?', payment, []],
    ['What are the payment terms?', payment, []],
  ])('%s against %s', (question, terms, expected) => {
    expect(unlistedPaymentTerms(question, terms)).toEqual(expected);
  });
});
