/// <reference lib="es2022.intl" />
import { pathToFileURL } from 'node:url';
import { getLIDModel } from 'fasttext.wasm.js';

const MIN_LANGUAGE_SCORE = 0.60;
const languageNames = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
const compositeScripts: Readonly<Record<string, readonly string[]>> = {
  Hans: ['Hani'],
  Hant: ['Hani'],
  Jpan: ['Hani', 'Hira', 'Kana'],
  Kore: ['Hang', 'Hani'],
};

let detectorPromise: ReturnType<typeof getLIDModel> | undefined;

export async function getKhutbahLanguageDetector() {
  detectorPromise ??= getLIDModel({
    modelPath: pathToFileURL(require.resolve('fasttext.wasm.js/dist/models/language-identification/assets/lid.176.ftz')).href,
  }).then(async detector => {
    await detector.load();
    return detector;
  });
  return detectorPromise;
}

export function describeKhutbahLanguage(code: string) {
  const locale = new Intl.Locale(code);
  const name = languageNames.of(locale.baseName);
  const script = locale.maximize().script;
  if (!name || !script) throw new Error('Unsupported target locale');

  const scripts = compositeScripts[script] ?? [script];
  return {
    code: locale.baseName,
    name,
    language: locale.language,
    scriptMatchers: scripts.map(value => new RegExp(`^\\p{Script_Extensions=${value}}$`, 'u')),
    sentences: new Intl.Segmenter(locale.baseName, { granularity: 'sentence' }),
  };
}

export async function matchesKhutbahTargetLanguage(
  text: string,
  target: ReturnType<typeof describeKhutbahLanguage>,
  detector: Awaited<ReturnType<typeof getKhutbahLanguageDetector>>,
): Promise<boolean> {
  for (const { segment } of target.sentences.segment(text.normalize('NFC'))) {
    const letters = segment.match(/\p{L}/gu) ?? [];
    if (!letters.length) continue;

    const matching = letters.filter(letter => target.scriptMatchers.some(script => script.test(letter)));
    if (matching.length <= letters.length / 2) return false;

    const prediction = await detector.identify(segment);
    if (
      (prediction.alpha2 !== target.language && prediction.alpha3 !== target.language) ||
      prediction.possibility < MIN_LANGUAGE_SCORE
    ) return false;
  }
  return true;
}
