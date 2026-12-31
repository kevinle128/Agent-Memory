/**
 * The texts of the Panel without the hook of the library, so that a component can be called as a function. A mock of
 * `react-i18next` gives this module the real one, because an import of the mocked module here would never end.
 */
import i18n from '../../web/node_modules/i18next';
import { enUS } from '../../web/src/i18n/en-US';
import { zhCN } from '../../web/src/i18n/zh-CN';

export async function translated(original: () => Promise<any>) {
  const library = await original();
  await i18n.use(library.initReactI18next).init({
    resources: { 'en-US': { translation: enUS }, 'zh-CN': { translation: zhCN } },
    lng: 'en-US',
    interpolation: { escapeValue: false },
  });
  return { ...library, useTranslation: () => ({ t: i18n.t.bind(i18n), i18n }) };
}

export { i18n };
