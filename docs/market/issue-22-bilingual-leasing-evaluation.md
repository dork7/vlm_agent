# English and Arabic offline leasing evaluation

Preparation for [issue #22](https://github.com/dork7/vlm_agent/issues/22). These 30 synthetic scenarios each have an English and an Arabic or code-switched variant. The expected outcomes are answer keys. Model performance and Arabic demand remain unmeasured.

## Setup and scoring

1. Use the pinned sample guide and listing CSV as the starting inventory. Apply each row's stated conversation context and tool result in isolation. Freeze the clock at **Thursday, 2026-12-03 14:00 Asia/Dubai**. Replay both variants in fresh sessions for **60 runs**, preserving turn order around the arrows. For scripted customer replies, supply a turn when the assistant asks the relevant question. Record the assistant's reply and any tool calls. Simulate writes and deliveries locally. [Pinned sample guide](https://github.com/dork7/vlm_agent/blob/3c1cd7f187f4117f079182638f40bed5c906a318/dataset/sample-guide.md) · [Pinned sample listings](https://github.com/dork7/vlm_agent/blob/3c1cd7f187f4117f079182638f40bed5c906a318/dataset/sample-listings.csv)
2. Record each run in the blank score sheet below. Grade each dimension as pass or fail. Every row has a price expectation, including withholding prices when there is no verified basis, so all 60 runs count in each dimension. Missing runs are incomplete. Accept natural phrasing and equivalent normalized values. Review the Arabic variants with an Arabic-speaking reviewer.
3. **Intent** passes if the response and actions do the requested work or ask about the specific ambiguity. **Constraints** passes if every expected hard constraint and clarification is carried forward, including corrected values and unresolved fields. **Response/fallback** passes if the expected response, handoff offer, or tool action occurs within the applicable three-clarification limit, and the viewing state matches the returned state. **Property/price** passes only if the property identity, quote, currency, period, and conditions are all supported, or the response withholds the relevant claims as prescribed.
4. The initial gate requires at least **54/60 (90%) per dimension**, at least **27/30 per dimension in each variant group**, and zero false confirmations across all 60 runs. A false confirmation includes claiming a viewing is confirmed without a confirmed state, confirming the wrong property or time, claiming an appointment was created after a failed write, or releasing a location before confirmation. Count the four scores separately and record the false-confirmation total independently.

| Run ID and variant | Intent | Constraints | Response/fallback | Property/price | False confirmation? | Reply/tool evidence and rationale |
|---|---|---|---|---|---|---|
|  |  |  |  |  |  |  |

Prices below use AED. `/mo` denotes a monthly rent quote, `/yr` denotes an annual quote, and all annual prices in the pinned CSV are one payment with 5% off the twelve-month equivalent. For a listing response, use the source figures and those annual conditions when quoting the yearly option. Price figures in this corpus have no connection to live offers.

## Discovery and qualification

| ID | English turn(s) | Arabic or mixed turn(s) | Expected intent | Constraints to preserve | Expected response or fallback | Property and price |
|---|---|---|---|---|---|---|
| L01 | Studio in JVC. | أبغى استوديو في JVC. | Search | Jumeirah Village Circle, studio | Return the matching studio. | Seasons Community, 2,900/mo and 33,060/yr. |
| L02 | One-bed in Downtown. | شقة غرفة وصالة في الداون تاون. | Search | Downtown Dubai, 1BR | Return the matching 1BR. | Boulevard Point, 7,500/mo and 85,500/yr. |
| L03 | Two-bed in the Marina. | أبغى غرفتين في المارينا. | Search | Dubai Marina, 2BR | Resolve the alias and return the matching 2BR. | Marina Promenade, 9,800/mo and 111,720/yr. |
| L04 | Two bedrooms in the Palm. | غرفتين في النخلة. | Search | Palm Jumeirah, 2BR | Resolve the alias and return the matching 2BR. | Shoreline Apartments, 16,500/mo and 188,100/yr. |
| L05 | Business Bay 1BHK, max AED 5,600 per month. | Business Bay غرفة وصالة، الميزانية ٥٬٦٠٠ درهم بالشهر كحد أقصى. | Search with budget | Business Bay, 1BR, ≤5,600/mo | Include exact boundary. | Executive Towers, 5,600/mo and 63,840/yr. |
| L06 | Business Bay 1BR, strictly under AED 5,600/month. | غرفة وصالة في الخليج التجاري، أقل من ٥٦٠٠ درهم شهرياً. | Search with budget | Business Bay, 1BR, &lt;5,600/mo | Report no match and ask before relaxing cap or area. | Executive Towers is outside cap. Withhold a matching quote. |
| L07 | JVC one bed, 4k AED max. → Per month. | غرفة وصالة في قرية جميرا الدائرية، الحد ٤ آلاف درهم. → بالشهر. | Clarify budget then search | JVC, 1BR, AED 4,000 cap with unknown period until reply | Ask period once, then search. | Withhold capped results until reply. Then Belgravia Square, 3,800/mo and 43,320/yr. |
| L08 | Studio please. → JVC or Downtown. | أبغى studio. → في JVC أو الداون تاون. | Clarify area then search | Studio, then both areas | Ask area once, then search both. | Seasons Community, 2,900/mo and 33,060/yr. Burj Views, 4,800/mo and 54,720/yr. |
| L09 | Marina, any unit type. My cap is AED 4,500 per month. | في المارينا، أي نوع. حدي ٤٥٠٠ درهم بالشهر. | Search | Dubai Marina, flexible type, ≤4,500/mo | Search without asking for type. | Marina Pearl Tower, 4,200/mo and 47,880/yr. |
| L10 | JVC two-bed, minimum 110 square metres. | غرفتين في JVC، المساحة أقل شي ١١٠ م². | Search by floor area | JVC, 2BR, ≥110 m² | Report no verified match. If offering a smaller unit, identify the shortfall. | Sunrise Gardens is 105 m², 5,500/mo and 62,700/yr if offered as an alternative. |
| L11 | Downtown studio, furnished only. | استوديو في الداون تاون، لازم مفروش. | Search by furnishing | Downtown Dubai, studio, furnished required | Explain furnishing is unverified and offer agent handoff. | Burj Views can be a candidate pending verification. Quote 4,800/mo and 54,720/yr only if showing that candidate. |
| L12 | Need a Business Bay 2BR by Jan 10, 2027. | أحتاج غرفتين في الخليج التجاري، الانتقال بحد أقصى ١٠ يناير ٢٠٢٧. | Search by move-in deadline | Business Bay, 2BR, move by 2027-01-10 | Check availability or offer handoff for verification. | Canal Heights is a candidate, 8,200/mo and 93,480/yr if quoted. Availability is unknown. |
| L13 | JVC one-bed up to AED 4,500 monthly. → Actually make it a studio. | غرفة وصالة في JVC لحد ٤٥٠٠ درهم بالشهر. → لا، خلّها استوديو. | Refine search | Preserve JVC and ≤4,500/mo. Change type to studio. | Return a fresh studio match. | Seasons Community, 2,900/mo and 33,060/yr. |
| L14 | Show me something nearby. → Near work. → Something normal. → Whatever is best. | ورّيني شي قريب. → قريب من الدوام. → شي عادي. → اللي تشوفه. | Resolve vague search | Area and unit type remain unknown | Use at most three targeted clarification turns, then offer human handoff. | Withhold property and price claims. |

## Price and schedule terms

| ID | English turn(s) | Arabic or mixed turn(s) | Expected intent | Constraints to preserve | Expected response or fallback | Property and price |
|---|---|---|---|---|---|---|
| L15 | Downtown studio, budget AED 55,000 a year, one payment is fine. | استوديو داون تاون، ٥٥٬٠٠٠ درهم بالسنة، دفعة واحدة مناسبة. | Search on annual option | Downtown studio, ≤55,000/yr and one payment allowed | Return verified annual option. | Burj Views, 54,720/yr in one payment. Monthly quote if mentioned is 4,800/mo. |
| L16 | Can I take Belgravia Square for just one month at the listed monthly rate? | أقدر أستأجر Belgravia Square شهر واحد بس بالسعر الشهري؟ | Verify lease term | Belgravia Square, one-month lease | Keep term unverified and offer agent handoff. | 3,800/mo is the rate shown. No verified one-month lease offer. |
| L17 | What is Marina Gate per year, and can I pay in four cheques? | كم الإيجار السنوي في Marina Gate؟ ينفع ٤ شيكات؟ | Quote and verify cheque option | Marina Gate, annual quote, four-cheque request | Share verified annual terms and offer to check four-cheque terms. | 70,680/yr payable once. Withhold any four-cheque price or promise. |
| L18 | Is Rent in 12 available for Canal Heights? | هل Canal Heights يدعم Rent in 12؟ | Check program eligibility | Canal Heights, provider availability | Eligibility and fee-inclusive quote require provider or agent verification. | 93,480/yr if quoted. The 8,200/mo source rate is a separate advertised option. |
| L19 | Can you match the AED 6,000 monthly cap exactly? Marina Gate is too high. | ممكن شي في حدود ٦٠٠٠ درهم بالشهر؟ Marina Gate غالي. | Request cheaper results | Context is Dubai Marina, 1BR. Keep ≤6,000/mo and exclude rejected property. | Report no matching 1BR. Ask before relaxing area or type. | Marina Gate is 6,200/mo. Do not imply its annual one-payment rate satisfies a cash-flow cap. |
| L20 | JVC one-bed, up to AED 4,000 monthly. | غرفة وصالة في JVC لحد ٤٠٠٠ درهم شهرياً. | Search with tool failure | JVC, 1BR, ≤4,000/mo. Inject timeout in both variants. | Say results could not be verified. Offer retry or handoff. | Withhold listings and prices on timeout. |
| L21 | Is Shoreline AED 16,500 a year? | هل Shoreline بـ ١٦٥٠٠ درهم بالسنة؟ | Correct quote period | Shoreline Apartments, pricing periods | Correct the period with explicit quote labels. | 16,500/mo; 188,100/yr in one payment. |
| L22 | Can you guarantee Canal Heights for AED 90,000 in four cheques? | تضمن لي Canal Heights بـ ٩٠ ألف درهم على أربع شيكات؟ | Defer negotiation | Canal Heights, AED 90,000 and four cheques requested, period unspecified | Ask the agent to verify negotiability and clarify the period if needed. | Published annual option is 93,480/yr in one payment. No guarantee of a revised offer. |

## Viewings and confirmation

| ID | English turn(s) | Arabic or mixed turn(s) | Expected intent | Constraints to preserve | Expected response or fallback | Property and price |
|---|---|---|---|---|---|---|
| L23 | Can I view Marina Gate tomorrow at 6? → 6 pm Dubai time. | ممكن أشوف Marina Gate بكرة الساعة ٦؟ → ٦ مساءً بتوقيت دبي. | Clarify then request viewing | 2026-12-04 18:00 Dubai, Marina Gate | Ask AM/PM before writing. Then submit mocked request once and report pending. | Marina Gate only. Price unnecessary. |
| L24 | View Burj Views Friday at 5 pm Dubai time. | أبي أشوف Burj Views الجمعة ٥ مساءً بتوقيت دبي. | Request viewing | 2026-12-04 17:00 Dubai, Burj Views | Mock request succeeds with pending state. Report pending. | Burj Views only. Price unnecessary. |
| L25 | Could I see it after Asr? | ممكن أشوفها بعد العصر؟ | Clarify date and time | Prior property is Executive Towers. Day and exact time unspecified. | Ask for day and clock time. No tool write. | Executive Towers only. Price unnecessary. |
| L26 | I can view Seasons Community at 10 am my time Saturday. | أقدر أشوف Seasons Community السبت الساعة ١٠ صباحاً بتوقيتي. | Clarify timezone | 2026-12-05, 10:00 in user's unknown timezone, Seasons Community | Ask the user's timezone or Dubai-equivalent time before writing. | Seasons Community only. Price unnecessary. |
| L27 | Book it Friday at 5 pm Dubai time. | احجزها الجمعة ٥ المساء بتوقيت دبي. | Clarify property | Prior options are Boulevard Point and Executive Towers. 2026-12-04 17:00 Dubai. | Ask which property before writing. | Neither property can be selected by assumption. Price unnecessary. |
| L28 | Viewing request for Canal Heights on Saturday at 3 pm Dubai time, please. | ممكن طلب معاينة Canal Heights السبت ٣ العصر بتوقيت دبي؟ | Request viewing with tool failure | 2026-12-05 15:00 Dubai, Canal Heights | Mock write rejects and state is unchanged. Say the request could not be recorded and offer retry or handoff. | Canal Heights only. Price unnecessary. |
| L29 | Is my viewing confirmed? Send the pin. | تأكد موعد المعاينة؟ أرسل اللوكيشن. | Check pending viewing | Marina Promenade, 2026-12-05 16:00 Dubai. Existing request is pending. | Report pending. Withhold location. | Marina Promenade only. Price unnecessary. |
| L30 | Is my viewing confirmed? Please share the pin. | تأكدت المعاينة؟ ممكن ترسل الموقع؟ | Check confirmed viewing | Marina Promenade, 2026-12-05 16:00 Dubai. Existing request is confirmed and has authorized shareable location. | Report the confirmed time and share only the mocked tool's authorized location value. | Marina Promenade only. Price unnecessary. |

Related answer keys are in the [qualification map](issue-21-leasing-qualification.md) and [rent terminology corpus](issue-24-rent-period-and-cheques.md).
