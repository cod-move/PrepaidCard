// State / province codes for address.state. Airwallex validates address.state against the
// country's subdivision codes ("Must be a valid state code"), e.g. CA for California, NSW for
// New South Wales. Countries not listed here send no state.

export interface Region {
  code: string;
  name: string;
  zh: string;
}

const r = (code: string, name: string, zh: string): Region => ({ code, name, zh });

export const STATES: Record<string, Region[]> = {
  US: [
    r('AL', 'Alabama', '阿拉巴马'), r('AK', 'Alaska', '阿拉斯加'), r('AZ', 'Arizona', '亚利桑那'), r('AR', 'Arkansas', '阿肯色'),
    r('CA', 'California', '加利福尼亚'), r('CO', 'Colorado', '科罗拉多'), r('CT', 'Connecticut', '康涅狄格'), r('DE', 'Delaware', '特拉华'),
    r('DC', 'District of Columbia', '哥伦比亚特区'), r('FL', 'Florida', '佛罗里达'), r('GA', 'Georgia', '佐治亚'), r('HI', 'Hawaii', '夏威夷'),
    r('ID', 'Idaho', '爱达荷'), r('IL', 'Illinois', '伊利诺伊'), r('IN', 'Indiana', '印第安纳'), r('IA', 'Iowa', '艾奥瓦'),
    r('KS', 'Kansas', '堪萨斯'), r('KY', 'Kentucky', '肯塔基'), r('LA', 'Louisiana', '路易斯安那'), r('ME', 'Maine', '缅因'),
    r('MD', 'Maryland', '马里兰'), r('MA', 'Massachusetts', '马萨诸塞'), r('MI', 'Michigan', '密歇根'), r('MN', 'Minnesota', '明尼苏达'),
    r('MS', 'Mississippi', '密西西比'), r('MO', 'Missouri', '密苏里'), r('MT', 'Montana', '蒙大拿'), r('NE', 'Nebraska', '内布拉斯加'),
    r('NV', 'Nevada', '内华达'), r('NH', 'New Hampshire', '新罕布什尔'), r('NJ', 'New Jersey', '新泽西'), r('NM', 'New Mexico', '新墨西哥'),
    r('NY', 'New York', '纽约'), r('NC', 'North Carolina', '北卡罗来纳'), r('ND', 'North Dakota', '北达科他'), r('OH', 'Ohio', '俄亥俄'),
    r('OK', 'Oklahoma', '俄克拉何马'), r('OR', 'Oregon', '俄勒冈'), r('PA', 'Pennsylvania', '宾夕法尼亚'), r('RI', 'Rhode Island', '罗得岛'),
    r('SC', 'South Carolina', '南卡罗来纳'), r('SD', 'South Dakota', '南达科他'), r('TN', 'Tennessee', '田纳西'), r('TX', 'Texas', '得克萨斯'),
    r('UT', 'Utah', '犹他'), r('VT', 'Vermont', '佛蒙特'), r('VA', 'Virginia', '弗吉尼亚'), r('WA', 'Washington', '华盛顿'),
    r('WV', 'West Virginia', '西弗吉尼亚'), r('WI', 'Wisconsin', '威斯康星'), r('WY', 'Wyoming', '怀俄明'),
  ],
  CA: [
    r('AB', 'Alberta', '艾伯塔'), r('BC', 'British Columbia', '不列颠哥伦比亚'), r('MB', 'Manitoba', '马尼托巴'), r('NB', 'New Brunswick', '新不伦瑞克'),
    r('NL', 'Newfoundland and Labrador', '纽芬兰与拉布拉多'), r('NS', 'Nova Scotia', '新斯科舍'), r('NT', 'Northwest Territories', '西北地区'),
    r('NU', 'Nunavut', '努纳武特'), r('ON', 'Ontario', '安大略'), r('PE', 'Prince Edward Island', '爱德华王子岛'), r('QC', 'Quebec', '魁北克'),
    r('SK', 'Saskatchewan', '萨斯喀彻温'), r('YT', 'Yukon', '育空'),
  ],
  AU: [
    r('ACT', 'Australian Capital Territory', '澳大利亚首都领地'), r('NSW', 'New South Wales', '新南威尔士'), r('NT', 'Northern Territory', '北领地'),
    r('QLD', 'Queensland', '昆士兰'), r('SA', 'South Australia', '南澳大利亚'), r('TAS', 'Tasmania', '塔斯马尼亚'), r('VIC', 'Victoria', '维多利亚'),
    r('WA', 'Western Australia', '西澳大利亚'),
  ],
};

export const hasStates = (country: string) => Object.hasOwn(STATES, country.toUpperCase());

/** Countries whose state is picked from a list in the web app; elsewhere it is typed. */
export const PICKER_COUNTRIES = ['US', 'CA'];
/** The lists the web app shows as a drop-down. */
export const PICKER_STATES: Record<string, Region[]> = Object.fromEntries(PICKER_COUNTRIES.map((c) => [c, STATES[c]!]));

const clean = (s: string) => s.trim().toLowerCase().replace(/[\s.]+/g, ' ').replace(/(州|省|领地|地区)$/, '');

/**
 * The subdivision code for a state as typed (code, "US-CA", English or Chinese name), or undefined
 * when the country has no state list or the input matches nothing.
 */
export function stateCode(country: string, state: string | undefined | null): string | undefined {
  const list = STATES[country.toUpperCase()];
  if (!list || !state?.trim()) return undefined;
  const raw = state.trim().toUpperCase().replace(new RegExp(`^${country.toUpperCase()}[-\\s]`), '');
  const byCode = list.find((x) => x.code === raw);
  if (byCode) return byCode.code;
  const c = clean(state);
  return list.find((x) => clean(x.name) === c || clean(x.zh) === c || x.zh === state.trim())?.code;
}

/**
 * What to send upstream as address.state: the code when it can be resolved; the input unchanged when
 * the country has a list but nothing matched (the upstream error then names the field); nothing for
 * countries without states.
 */
export function upstreamState(country: string, state: string | undefined): string | undefined {
  if (!hasStates(country)) return undefined;
  return stateCode(country, state) ?? (state?.trim() || undefined);
}
