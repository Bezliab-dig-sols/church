// Resilient data access: uses Prisma when the database is reachable, and falls
// back to curated content so the website and the Daily Reading app never break
// because of a transient database outage or an unapplied migration.

const prisma = require("./db");

const DB_TIMEOUT_MS = 1200;
const COOLDOWN_MS = 30 * 1000;
let lastDbError = null;
let circuitOpenUntil = 0;
let warnLogged = false;

async function withTimeout(promise, ms = DB_TIMEOUT_MS) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Database timeout")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function safeQuery(fn, fallback) {
  if (Date.now() < circuitOpenUntil) return fallback;
  try {
    const result = await withTimeout(fn());
    lastDbError = null;
    warnLogged = false;
    return result;
  } catch (err) {
    lastDbError = (err.message || String(err)).split("\n")[0].trim();
    circuitOpenUntil = Date.now() + COOLDOWN_MS;
    if (!warnLogged) {
      console.warn("[data] Database unavailable, using fallback content:", lastDbError);
      warnLogged = true;
    }
    return fallback;
  }
}

function dbStatus() {
  return { connected: lastDbError === null, lastError: lastDbError };
}

// ---------- Fallback content (mirrors the original site) ----------

const FALLBACK_ANNOUNCEMENTS = [
  {
    id: 1,
    title: "Celebration of His Resurrection",
    body: "Join us by 8am on Sunday as we celebrate the resurrection of the Lord with expository study of the Word, uplifting worship, and fellowship. All are welcome!",
    color: "green",
    active: true,
    createdAt: new Date("2026-02-25T00:00:00Z"),
  },
  {
    id: 2,
    title: "Hour of Revelation — March 3",
    body: "We are encouraged to attend the service to receive revelation from the Lord.",
    color: "red",
    active: true,
    createdAt: new Date("2026-02-24T00:00:00Z"),
  },
  {
    id: 3,
    title: "Sabbath for the Troubled — 2nd Saturday of the Month, 9am",
    body: "All and sundry are invited! Come prepared to experience peace in the storm of life.",
    color: "yellow",
    active: true,
    createdAt: new Date("2026-02-26T00:00:00Z"),
  },
  {
    id: 4,
    title: "Weekend of Transfiguration",
    body: "Join us for a powerful weekend of transformation and encounter with the Master of the Universe. Special guests and powerful ministration await!",
    color: "green",
    active: true,
    createdAt: new Date("2026-02-10T00:00:00Z"),
  },
];

const FALLBACK_EVENTS = [
  {
    id: 1,
    title: "40-Day Prayer & Fasting Revival",
    category: "special",
    date: "Mar 1 – Apr 9, 2026",
    venue: "Main Sanctuary",
    description: "Join the church in 40 days of consecrated prayer and fasting to usher in breakthrough and revival.",
    createdAt: new Date("2026-02-20T00:00:00Z"),
  },
  {
    id: 2,
    title: "Weekend of Transfiguration",
    category: "quarterly",
    date: "Mar 20 – 22, 2026",
    venue: "Church Auditorium",
    description: "Three days of powerful ministry, worship, and fellowship with guest ministers from across the nation.",
    createdAt: new Date("2026-02-18T00:00:00Z"),
  },
  {
    id: 3,
    title: "Youth Breakfast & Mentoring",
    category: "monthly",
    date: "Mar 28, 2026",
    venue: "Fellowship Hall",
    description: "Monthly breakfast for young adults with mentoring, networking, and morning devotion.",
    createdAt: new Date("2026-02-15T00:00:00Z"),
  },
  {
    id: 4,
    title: "All-Night Vigil",
    category: "monthly",
    date: "Last Friday of Every Month",
    venue: "Main Sanctuary",
    description: "Monthly night of worship, intercession, and prayer warfare, 10 PM to dawn.",
    createdAt: new Date("2026-02-12T00:00:00Z"),
  },
  {
    id: 5,
    title: "Power Hour Prayer Meeting",
    category: "midweek",
    date: "Every Tuesday, 5:00 PM",
    venue: "Church Auditorium",
    description: "Spirit-filled intercession session led by the prayer department.",
    createdAt: new Date("2026-02-10T00:00:00Z"),
  },
  {
    id: 6,
    title: "GCC Youth Camp 2026",
    category: "special",
    date: "Jun 6 – 8, 2026",
    venue: "Covenant Retreat Centre",
    description: "Three-day camp for ages 13–25 with leadership, worship, sports, and discipleship activities.",
    createdAt: new Date("2026-02-08T00:00:00Z"),
  },
];

const FALLBACK_SERMONS = [
  {
    id: 1,
    title: "The Anatomy of a Breakthrough",
    speaker: "Pastor Soji Adeniji",
    date: "Feb 16, 2026",
    category: "Faith",
    mediaUrl: "",
    createdAt: new Date("2026-02-16T00:00:00Z"),
  },
  {
    id: 2,
    title: "When Prayer Changes Nothing (But Changes You)",
    speaker: "Pastor Soji Adeniji",
    date: "Feb 9, 2026",
    category: "Prayer",
    mediaUrl: "",
    createdAt: new Date("2026-02-09T00:00:00Z"),
  },
  {
    id: 3,
    title: "Marriage: Building on the Right Foundation",
    speaker: "Pastor Mrs. Grace Adeyemi",
    date: "Feb 2, 2026",
    category: "Family",
    mediaUrl: "",
    createdAt: new Date("2026-02-02T00:00:00Z"),
  },
  {
    id: 4,
    title: "The Year of Open Doors — Prophetic Declaration 2026",
    speaker: "Pastor Soji Adeniji",
    date: "Jan 5, 2026",
    category: "Prophecy",
    mediaUrl: "",
    createdAt: new Date("2026-01-05T00:00:00Z"),
  },
  {
    id: 5,
    title: "Rooted: Growing Deep in Dry Seasons",
    speaker: "Pastor Joshua Nwosu",
    date: "Jan 26, 2026",
    category: "Growth",
    mediaUrl: "",
    createdAt: new Date("2026-01-26T00:00:00Z"),
  },
  {
    id: 6,
    title: "Standing on the Promises: Faith for the Impossible",
    speaker: "Deacon Samuel Okeke",
    date: "Jan 19, 2026",
    category: "Faith",
    mediaUrl: "",
    createdAt: new Date("2026-01-19T00:00:00Z"),
  },
];

const FALLBACK_RESOURCES = [
  {
    id: 1,
    title: "Sunday Bulletin — Feb 22, 2026",
    category: "BULLETIN",
    description: "This week's order of service, announcements, tithing update, and weekly Bible reading plan.",
    filePath: null,
    fileSize: "450 KB",
    fileType: "PDF",
    uploadedAt: new Date("2026-02-21T00:00:00Z"),
  },
  {
    id: 2,
    title: "Daily Devotional — February 2026",
    category: "DEVOTIONAL",
    description: "31-day devotional guide for the month. Scripture, reflection, and prayer points for each day.",
    filePath: null,
    fileSize: "1.2 MB",
    fileType: "PDF",
    uploadedAt: new Date("2026-01-31T00:00:00Z"),
  },
  {
    id: 3,
    title: "Annual Convention Programme 2026",
    category: "PROGRAMME",
    description: "Full schedule, speaker profiles, accommodation info, and registration details.",
    filePath: null,
    fileSize: "2.1 MB",
    fileType: "PDF",
    uploadedAt: new Date("2026-02-10T00:00:00Z"),
  },
  {
    id: 4,
    title: "Youth Camp Application Form 2026",
    category: "FORM",
    description: "Download, complete, and return to the church office by May 15.",
    filePath: null,
    fileSize: "120 KB",
    fileType: "DOCX",
    uploadedAt: new Date("2026-02-10T00:00:00Z"),
  },
  {
    id: 5,
    title: "40-Day Fasting Prayer Guide",
    category: "ANNOUNCEMENT",
    description: "Structured daily prayer and fasting guide for the annual 40-Day Prayer & Fasting Revival.",
    filePath: null,
    fileSize: "800 KB",
    fileType: "PDF",
    uploadedAt: new Date("2026-02-20T00:00:00Z"),
  },
  {
    id: 6,
    title: "New Member Registration Form",
    category: "FORM",
    description: "Welcome to the family! Complete this form and return it to the membership desk.",
    filePath: null,
    fileSize: "95 KB",
    fileType: "PDF",
    uploadedAt: new Date("2026-01-01T00:00:00Z"),
  },
];

// Rotating sample readings used until the admin publishes dated readings in the database.
const SAMPLE_READINGS = [
  {
    title: "The Lord Is My Shepherd",
    passage: "Psalm 23:1–6",
    verse: "The LORD is my shepherd; I shall not want. — Psalm 23:1",
    body: "David writes from a place of deep trust, not from an absence of trouble. A shepherd supplies, guides, protects, and restores. When we let the Lord lead, anxious striving gives way to quiet confidence: green pastures, still waters, and a table prepared even in the presence of enemies. Today, name one way the Lord has provided for you, and deliberately follow His leading in one decision.",
    prayer: "Lord, teach me to trust Your care today. Lead me beside still waters and restore my soul. Amen.",
  },
  {
    title: "Strength for the Weary",
    passage: "Isaiah 40:31",
    verse: "But they that wait upon the LORD shall renew their strength. — Isaiah 40:31",
    body: "Waiting on the Lord is not passive resignation; it is active dependence. Strength is renewed in the rhythm of seeking Him rather than in the rush to fix everything ourselves. If you feel worn down, pause and let His promises carry you for the next step only. Mounting up with wings like eagles begins with one quiet moment of surrender.",
    prayer: "Father, renew my strength as I wait on You. Let me walk and not faint. Amen.",
  },
  {
    title: "A Lamp Unto My Feet",
    passage: "Psalm 119:105",
    verse: "Thy word is a lamp unto my feet, and a light unto my path. — Psalm 119:105",
    body: "A lamp does not illuminate the whole journey at once; it lights the next step. God's Word gives enough light to move faithfully today without needing to see every turn ahead. Open your Bible before the noise of the day begins, and let one verse shape your choices, your words, and your attitude.",
    prayer: "Lord, make Your Word my daily guide. Give me a teachable heart to obey it. Amen.",
  },
  {
    title: "Ask, Seek, Knock",
    passage: "Matthew 7:7–11",
    verse: "Ask, and it shall be given you; seek, and ye shall find; knock, and it shall be opened unto you. — Matthew 7:7",
    body: "Jesus invites us into a living relationship of asking, seeking, and knocking — persistent, humble dependence on a generous Father. The reassurance that follows is startling: if earthly parents know how to give good gifts, how much more does our Father in heaven? Bring today's need to Him with honesty and expectation.",
    prayer: "Gracious Father, I bring my needs to You. Help me seek You first and trust Your good gifts. Amen.",
  },
  {
    title: "Peace That Guards the Heart",
    passage: "Philippians 4:6–7",
    verse: "The peace of God, which passeth all understanding, shall keep your hearts and minds through Christ Jesus. — Philippians 4:7",
    body: "Paul does not tell us to pretend anxiety does not exist; he tells us to trade it for prayer, supplication, and thanksgiving. Gratitude changes the lens through which we see our circumstances, and God's peace stands guard over both heart and mind. Take one worry to Him in prayer right now and leave it there.",
    prayer: "Lord, replace my anxiety with Your peace. Guard my heart and mind in Christ Jesus. Amen.",
  },
  {
    title: "Walk in Love",
    passage: "Ephesians 5:1–2",
    verse: "Walk in love, as Christ also hath loved us. — Ephesians 5:2",
    body: "Christian love is not merely a feeling; it is a direction of life modelled on Christ's self-giving. It shows up in patience with family, kindness to strangers, and grace in disagreement. Today, choose one concrete act of love that costs you a little comfort and gives someone else a glimpse of the Gospel.",
    prayer: "Jesus, make my life a reflection of Your love. Help me love practically today. Amen.",
  },
  {
    title: "Rejoice in Hope",
    passage: "Romans 12:12",
    verse: "Rejoicing in hope; patient in tribulation; continuing instant in prayer. — Romans 12:12",
    body: "Hope is a discipline as much as a gift. It keeps us steady in tribulation and keeps prayer alive when answers seem slow. The church is called to be a community of resilient hope — rejoicing not because life is easy, but because Christ is faithful. Share a word of hope with someone who needs it today.",
    prayer: "Lord, anchor my hope in You. Give me patience in trial and a spirit of prayer. Amen.",
  },
];

function todayISO(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function sampleReadingFor(date = new Date()) {
  const dayIndex = Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) / 86400000);
  const base = SAMPLE_READINGS[((dayIndex % SAMPLE_READINGS.length) + SAMPLE_READINGS.length) % SAMPLE_READINGS.length];
  return {
    id: 0,
    readingDate: todayISO(date),
    ...base,
    published: true,
    isSample: true,
  };
}

function sampleReadings(limit = 7) {
  const now = new Date();
  return Array.from({ length: Math.min(Math.max(Number(limit) || 7, 1), 31) }, (_, i) => {
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() - i);
    return sampleReadingFor(d);
  });
}

// ---------- Public query helpers ----------

async function getAnnouncements() {
  const rows = await safeQuery(
    () => prisma.announcement.findMany({ where: { active: true }, orderBy: { createdAt: "desc" }, take: 10 }),
    FALLBACK_ANNOUNCEMENTS,
  );
  return rows && rows.length ? rows : FALLBACK_ANNOUNCEMENTS;
}

async function getEvents() {
  const rows = await safeQuery(
    () => prisma.event.findMany({ orderBy: { createdAt: "desc" } }),
    FALLBACK_EVENTS,
  );
  return rows && rows.length ? rows : FALLBACK_EVENTS;
}

async function getSermons() {
  const rows = await safeQuery(
    () => prisma.sermon.findMany({ orderBy: { createdAt: "desc" } }),
    FALLBACK_SERMONS,
  );
  return rows && rows.length ? rows : FALLBACK_SERMONS;
}

async function getResources() {
  const rows = await safeQuery(
    () => prisma.resource.findMany({ orderBy: { uploadedAt: "desc" } }),
    FALLBACK_RESOURCES,
  );
  return rows && rows.length ? rows : FALLBACK_RESOURCES;
}

async function getHomeData() {
  const [announcements, events] = await Promise.all([getAnnouncements(), getEvents()]);
  return { announcements: announcements.slice(0, 4), events: events.slice(0, 3) };
}

async function getDailyReading(date = todayISO()) {
  const row = await safeQuery(
    () => prisma.dailyReading.findUnique({ where: { readingDate: date } }),
    null,
  );
  if (row && row.published) return { ...row, isSample: false };

  // If a specific date is requested and has no published reading, fall back to
  // today's reading so the app always has something to display.
  if (date !== todayISO()) {
    const today = await safeQuery(
      () => prisma.dailyReading.findUnique({ where: { readingDate: todayISO() } }),
      null,
    );
    if (today && today.published) return { ...today, isSample: false };
    return sampleReadingFor(new Date());
  }
  return sampleReadingFor(new Date());
}

async function getDailyReadings(limit = 7) {
  const n = Math.min(Math.max(Number(limit) || 7, 1), 31);
  const rows = await safeQuery(
    () => prisma.dailyReading.findMany({
      where: { published: true },
      orderBy: { readingDate: "desc" },
      take: n,
    }),
    [],
  );
  if (rows && rows.length) return rows.map((r) => ({ ...r, isSample: false }));
  return sampleReadings(n);
}

module.exports = {
  prisma,
  safeQuery,
  withTimeout,
  dbStatus,
  todayISO,
  SAMPLE_READINGS,
  getAnnouncements,
  getEvents,
  getSermons,
  getResources,
  getHomeData,
  getDailyReading,
  getDailyReadings,
};
