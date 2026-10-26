import { QURAN_SURAHS } from './quran-catalog';
import { normalizePassageName, QuranRequest, QuranResolution } from './quran-request';

interface QuranLabels {
  actions: [string, string, string];
  choose: (action: string) => string;
  unknown: (name: string) => string;
  ambiguous: string;
  range: (max: number) => string;
  unavailable: string;
  missingTranslation: string;
  translation: string;
}

const LABELS: Record<string, QuranLabels> = {
  en: {
    actions: ['display', 'recite', 'display and recite'],
    choose: (action) => `Which surah or passage would you like me to ${action}?`,
    unknown: (name) => `I couldn’t identify a surah or passage named “${name}”.`,
    ambiguous: 'Please clarify the passage name and ayah range.',
    range: (max) => `Please request a whole-number ayah range between 1 and ${max}, with the start no greater than the end.`,
    unavailable: 'The complete requested passage is unavailable in the database. Please try again later.',
    missingTranslation: 'Translation unavailable.', translation: 'Translation',
  },
  bn: {
    actions: ['দেখাতে', 'তিলাওয়াত করতে', 'দেখাতে ও তিলাওয়াত করতে'],
    choose: (action) => `আপনি কোন সূরা বা আয়াত ${action} চান?`,
    unknown: (name) => `“${name}” নামে কোনো সূরা বা আয়াত শনাক্ত করতে পারিনি।`,
    ambiguous: 'অনুগ্রহ করে সূরার নাম ও আয়াতের সীমা স্পষ্ট করুন।',
    range: (max) => `অনুগ্রহ করে ১ থেকে ${max}-এর মধ্যে পূর্ণসংখ্যায় আয়াতের সীমা দিন; শুরুর আয়াত শেষের আয়াতের পরে হতে পারবে না।`,
    unavailable: 'অনুরোধ করা সম্পূর্ণ আয়াতসমূহ ডাটাবেসে পাওয়া যাচ্ছে না। পরে আবার চেষ্টা করুন।',
    missingTranslation: 'অনুবাদ পাওয়া যায়নি।', translation: 'অনুবাদ',
  },
  ar: {
    actions: ['عرضه', 'تلاوته', 'عرضه وتلاوته'],
    choose: (action) => `ما السورة أو المقطع الذي تريد ${action}؟`,
    unknown: (name) => `لم أتمكن من تحديد سورة أو مقطع باسم «${name}».`,
    ambiguous: 'يرجى توضيح اسم السورة ونطاق الآيات.',
    range: (max) => `يرجى تحديد أرقام آيات صحيحة من 1 إلى ${max} بترتيب تصاعدي.`,
    unavailable: 'المقطع المطلوب غير متاح بالكامل في قاعدة البيانات. يرجى المحاولة لاحقًا.',
    missingTranslation: 'الترجمة غير متاحة.', translation: 'الترجمة',
  },
  tr: {
    actions: ['göstermemi', 'okumamı', 'göstermemi ve okumamı'],
    choose: (action) => `Hangi sureyi veya bölümü ${action} istersiniz?`,
    unknown: (name) => `“${name}” adlı bir sure veya bölüm belirleyemedim.`,
    ambiguous: 'Lütfen sure adını ve ayet aralığını netleştirin.',
    range: (max) => `Lütfen 1 ile ${max} arasında, artan sırada tam sayı ayet numaraları belirtin.`,
    unavailable: 'İstenen bölümün tamamı veritabanında mevcut değil. Lütfen daha sonra deneyin.',
    missingTranslation: 'Çeviri mevcut değil.', translation: 'Çeviri',
  },
  id: {
    actions: ['tampilkan', 'lantunkan', 'tampilkan dan lantunkan'],
    choose: (action) => `Surah atau bagian mana yang ingin Anda saya ${action}?`,
    unknown: (name) => `Saya tidak dapat mengenali surah atau bagian bernama “${name}”.`,
    ambiguous: 'Mohon perjelas nama surah dan rentang ayatnya.',
    range: (max) => `Mohon tentukan nomor ayat bilangan bulat dari 1 hingga ${max} dalam urutan menaik.`,
    unavailable: 'Bagian yang diminta tidak tersedia lengkap dalam basis data. Silakan coba lagi nanti.',
    missingTranslation: 'Terjemahan tidak tersedia.', translation: 'Terjemahan',
  },
  es: {
    actions: ['mostrar', 'recitar', 'mostrar y recitar'],
    choose: (action) => `¿Qué sura o pasaje desea que le pueda ${action}?`,
    unknown: (name) => `No pude identificar una sura o pasaje llamado «${name}».`,
    ambiguous: 'Aclare el nombre de la sura y el intervalo de aleyas.',
    range: (max) => `Indique números enteros de aleyas entre 1 y ${max}, en orden ascendente.`,
    unavailable: 'El pasaje completo no está disponible en la base de datos. Inténtelo más tarde.',
    missingTranslation: 'Traducción no disponible.', translation: 'Traducción',
  },
  fr: {
    actions: ['afficher', 'réciter', 'afficher et réciter'],
    choose: (action) => `Quelle sourate ou quel passage souhaitez-vous que je puisse ${action} ?`,
    unknown: (name) => `Je n’ai pas identifié de sourate ou de passage nommé « ${name} ».`,
    ambiguous: 'Veuillez préciser la sourate et les numéros des versets.',
    range: (max) => `Veuillez indiquer des numéros de versets entiers de 1 à ${max}, dans l’ordre croissant.`,
    unavailable: 'Le passage complet est indisponible dans la base de données. Veuillez réessayer plus tard.',
    missingTranslation: 'Traduction indisponible.', translation: 'Traduction',
  },
  ru: {
    actions: ['показать', 'прочитать вслух', 'показать и прочитать вслух'],
    choose: (action) => `Какую суру или отрывок вы хотите ${action}?`,
    unknown: (name) => `Не удалось определить суру или отрывок с названием «${name}».`,
    ambiguous: 'Уточните название суры и диапазон аятов.',
    range: (max) => `Укажите целые номера аятов от 1 до ${max} в порядке возрастания.`,
    unavailable: 'Запрошенный отрывок доступен в базе данных не полностью. Попробуйте позже.',
    missingTranslation: 'Перевод недоступен.', translation: 'Перевод',
  },
  zh: {
    actions: ['显示', '诵读', '显示并诵读'],
    choose: (action) => `您希望${action}哪一章或哪段经文？`,
    unknown: (name) => `无法识别名为“${name}”的章节或经文。`,
    ambiguous: '请明确章节名称和经文范围。',
    range: (max) => `请指定从1到${max}的整数经文编号，并按升序排列。`,
    unavailable: '数据库中缺少所请求的完整经文，请稍后重试。',
    missingTranslation: '暂无译文。', translation: '译文',
  },
};

export function quranLabels(language: string): QuranLabels {
  return LABELS[language] ?? LABELS.en;
}

export function localizedSurahName(number: number, language: string): string {
  const surah = QURAN_SURAHS.find((row) => row.surah_number === number)!;
  return language === 'bn' ? surah.name_bn : language === 'ar' ? surah.name_ar : surah.name_en;
}

export function quranClarificationReply(request: QuranRequest, resolution: QuranResolution, language: string): string {
  const labels = quranLabels(language);
  if (resolution.status === 'invalid_range') return labels.range(resolution.maxAyahs);
  if (resolution.status === 'resolved') throw new Error('Resolved passage does not need clarification');
  const action = labels.actions[request.mode === 'text' ? 0 : request.mode === 'audio' ? 1 : 2];
  let question = labels.choose(action);
  if (language === 'en' && request.ayahs.kind === 'range' && request.ayahs.start === 1) {
    const count = request.ayahs.end === 7 ? 'seven' : String(request.ayahs.end);
    question = `Which surah’s first ${count} ayahs would you like me to ${action}?`;
  }
  if (resolution.reason === 'missing_target') return question;
  if (resolution.reason === 'ambiguous_target') return `${labels.ambiguous} ${question}`;
  const target = resolution.requestedTarget ?? '';
  const isAllah = ['Allah', 'الله', 'আল্লাহ'].some((name) => normalizePassageName(name) === normalizePassageName(target));
  const prefix = isAllah && language === 'en' ? `There is no surah named “${target}.”` : labels.unknown(target);
  return `${prefix} ${question}`;
}
