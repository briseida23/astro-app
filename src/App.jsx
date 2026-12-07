import { useState, useMemo, useEffect, useRef, useSyncExternalStore, lazy, Suspense } from 'react';
import {
  ASPECTS,
  HOUSE_SYSTEMS,
  calculateNatal,
  calculateTransitPlanets,
  calculateProgressions,
  calculateReturn,
  returnsAround,
  calculateDirections,
  lunationPhase,
  progressedMoonIngresses,
  directionIngresses,
  DIRECTION_ARCS,
  RETURNS,
  toUtcDate,
  offsetForZone,
  formatOffset,
  momentAt,
  shiftMoment,
  pad,
  EXTRA_OBJECTS,
  extrasReady,
  CONTACT_METHODS,
  orbWindowsCached,
  momentAtOffset,
} from './utils/ephemeris';
import { ANGLE_IDS, findAspects, ORB_PRESET_KEYS } from './utils/aspects';
import { calculateBalance } from './utils/balance';
import { calculateDispositors } from './utils/dispositors';
import { findAspectPatterns, findTransitPatterns } from './utils/aspectPatterns';
import { loadSettings, saveSettings, loadSession, saveSession, normalizeSettings } from './utils/settings';
import * as api from './utils/api';
import { ChartWheel } from './components/ChartWheel';
import { PlanetTable } from './components/PlanetTable';
import { AspectTable } from './components/AspectTable';
import { BalancePanel } from './components/BalancePanel';
import { PatternsPanel, TransitEvents } from './components/PatternsPanel';
import { BirthModal } from './components/BirthForm';
import { MomentButton, StepBar, ReturnPicker } from './components/TransitBar';
import { DynamicsPanel } from './components/DynamicsPanel';
import { SearchPanel } from './components/SearchPanel';
import { EventsPanel } from './components/EventsPanel';
import { RectificationPanel } from './components/RectificationPanel';
import { CalendarPanel } from './components/CalendarPanel';

// The help guide (its texts in three languages) loads the first time it is opened.
const HelpModal = lazy(() => import('./components/HelpModal').then((m) => ({ default: m.HelpModal })));
import { SettingsModal } from './components/SettingsModal';
import { AuthModal } from './components/AuthModal';
import { LockIcon } from './components/LockIcon';
import { AccountMenu } from './components/AccountMenu';
import { MobileMenu } from './components/MobileMenu';
import { ClientsModal } from './components/ClientsModal';
import { AboutModal } from './components/AboutModal';
import { APP_NAME, DONATE_URL } from './appInfo';
import { SparklesIcon } from './components/SparklesIcon';
import { Tabs } from './components/Tabs';
import { detectCurrentPlace, placeFields, withoutPlace, withoutClient } from './utils/location';
import { I18nContext, LANGUAGES, loadLanguage, saveLanguage, translate, placeName } from './i18n';


/** Current local date/time and the browser's UTC offset. */
function nowLocal() {
  const d = new Date();
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
    utcOffset: -d.getTimezoneOffset() / 60,
    live: true,
  };
}

const DEFAULT_TIME_ZONE = 'Europe/Kyiv';

function defaultBirth() {
  const { date, time } = nowLocal();
  return {
    date,
    time,
    utcOffset: offsetForZone(DEFAULT_TIME_ZONE, date, time),
    timeZone: DEFAULT_TIME_ZONE,
    // The default city is shown by translation key; cities found by search keep their own name.
    place: 'Київ, Україна',
    placeKey: 'kyiv',
    latitude: 50.4501,
    longitude: 30.5234,
  };
}

// Data entered before a reload (kept for 30 minutes after the last change).
const savedSession = loadSession();
// Sessions saved before the default city got a translation key.
if (savedSession?.birth?.place === 'Київ, Україна' && !('placeKey' in savedSession.birth)) {
  savedSession.birth.placeKey = 'kyiv';
}

// With nothing saved, the chart starts at the user's current location (Kyiv until it resolves
// or if permission is denied). Started once at load, so StrictMode doesn't ask twice.
const currentPlace = savedSession ? null : detectCurrentPlace(loadLanguage());

/** 2026-10-13 → "13 октября 2026 г." / "13 жовтня 2026 р." / "October 13, 2026". */
const formatDate = (iso, lang) => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(y, m - 1, d));
};

function Legend({ aspectColors, t }) {
  return (
    <div className="flex flex-wrap justify-center gap-x-5 gap-y-1.5 text-[11px] text-slate-500">
      {ASPECTS.map((a) => (
        <span key={a.id} className="flex items-center gap-1.5">
          <span className="inline-block h-px w-5" style={{ backgroundColor: aspectColors[a.id], height: 1.5 }} />
          <span className="astro">{a.glyph}</span> {t(`aspect.${a.id}`)}
        </span>
      ))}
      <span className="flex items-center gap-1.5">
        <span className="inline-block w-5 border-t-[1.5px] border-dashed border-slate-400" />
        {t('legend.separating')}
      </span>
      <span className="flex items-center gap-1.5">
        <span className="inline-block h-[3px] w-5 rounded bg-slate-500" />
        {t('legend.exact')}
      </span>
    </div>
  );
}

// Two wheels side by side need a wide screen; phones and tablets keep one wheel.
const WIDE = '(min-width: 1024px)';
const subscribeWide = (onChange) => {
  const query = window.matchMedia(WIDE);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
};
const isWide = () => window.matchMedia(WIDE).matches;

/** A saved moment: one that was "now" (never moved by hand) is "now" again after a reload. */
const restoreMoment = (saved) => (saved.live ? momentAt(saved, Date.now()) : saved);

/**
 * A forecast moment with its place: its own place once one is chosen. Until then it follows the
 * birth place: the stored instant is shown on the birth place's clock, and edits never store that
 * place, so changing the birth city later moves this place along with it.
 */
function placedMoment(moment, birth) {
  if (moment.latitude != null) return moment;
  const merged = { ...moment, ...placeFields(birth) };
  const ms = toUtcDate(moment.date, moment.time, moment.utcOffset).getTime();
  return Number.isNaN(ms) ? merged : momentAt(merged, ms);
}

// Returns listed around the one shown: solars five years each way, lunars half a year.
const RETURN_LIST_SPAN = { solar: 5, lunar: 6 };

/** The moment (on `moment`'s clock) a minute past return `date`, so the bar shows that return and it stays the last one. */
const atReturn = (moment, date) => momentAt(moment, date.getTime() + 60000);


/** Points of a forecast method for `date`: transits at `place`, progressions and directions from the birth chart. */
function forecastPoints(method, natal, date, place, { houseSystem, pointTypes, directions }, extras) {
  if (method === 'progressions') return calculateProgressions(natal, date, houseSystem, extras, pointTypes);
  if (method === 'directions') return calculateDirections(natal, date, directions);
  return calculateTransitPlanets(date, natal.houses, place, houseSystem, extras, pointTypes);
}

/** Transit points without the transit ASC and MC unless the setting shows them. */
const withoutTransitAngles = (method, points, show) =>
  method === 'transit' && !show ? points.filter((p) => !ANGLE_IDS.has(p.id)) : points;

/** Forecast aspects with the separating ones past `separatingOrb` hidden or dimmed. */
function withSeparating(aspects, { separating, separatingOrb }) {
  return aspects.flatMap((a) => {
    const past = !a.applying && a.orb > separatingOrb;
    if (past && separating === 'hide') return [];
    return [past && separating === 'dim' ? { ...a, faded: true } : a];
  });
}

/** What to highlight for a hovered planet, aspect or house of one wheel; null for anything else. */
function pointFocus(hover, aspects, planets) {
  if (hover?.type === 'planet') {
    return {
      planets: new Set([hover.key]),
      aspects: new Set(aspects.filter((a) => a.a.key === hover.key || a.b.key === hover.key).map((a) => a.id)),
    };
  }
  if (hover?.type === 'aspect') {
    const aspect = aspects.find((a) => a.id === hover.id);
    return aspect ? { planets: new Set([aspect.a.key, aspect.b.key]), aspects: new Set([aspect.id]) } : null;
  }
  if (hover?.type === 'house') {
    return {
      house: hover.index,
      planets: new Set(planets.filter((p) => p.house === hover.index + 1).map((p) => p.key)),
      aspects: new Set(),
    };
  }
  return null;
}

/**
 * Highlight in one wheel for a planet hovered in the other: the same object in every ring, with its
 * aspects in this wheel, so the other aspects fade the same way as in the hovered wheel.
 */
function sameObjectFocus(hover, points, aspects) {
  if (hover?.type !== 'planet') return null;
  const id = hover.key.slice(hover.key.indexOf(':') + 1);
  const planets = new Set(points.filter((p) => p.id === id).map((p) => p.key));
  return { planets, aspects: new Set(aspects.filter((a) => planets.has(a.a.key) || planets.has(a.b.key)).map((a) => a.id)) };
}

// Tabs under the chart in the order of a consultation: a chart of its own (natal, solar, lunar)
// goes from the positions to aspects, figures and the element balance, then to time; a forecast
// starts from its aspects to the natal chart. The calendar and search stay in the natal chart too,
// for a general forecast.
const STATIC_TABS = ['planets', 'aspects', 'patterns', 'balance', 'dynamics', 'events', 'calendar', 'search'];
const FORECAST_TABS = ['aspects', 'patterns', 'dynamics', 'calendar', 'search', 'planets', 'events'];
/** Whether a mode draws a forecast ring around the natal chart (transits, progressions, directions). */
const isForecast = (mode) => mode in ORB_PRESET_KEYS;
const tabIdsOf = (mode) => (isForecast(mode) ? FORECAST_TABS : STATIC_TABS);
/** The chosen tab where the mode has it, else the mode's first tab. */
const activeTabOf = (mode, tab) => (tabIdsOf(mode).includes(tab) ? tab : tabIdsOf(mode)[0]);
// Tools that stay open when switching between a chart of its own and a forecast; any other tab gives way to the new mode's first.
const KEPT_TABS = new Set(['dynamics', 'calendar', 'search', 'events']);

// Natal chart alone, or with the ring of a forecast method; labels are `mode.<id>`.
const MODES = ['natal', 'transit', 'progressions', 'directions', 'solar', 'lunar'];
// Without an account only the natal chart is open; the others ask to sign in, and there is no second wheel.
const SIGNED_IN_KEY = 'astro-app:signed-in';
const LOCKED_MODES = new Set(MODES.filter((id) => id !== 'natal'));


function IconButton({ onClick, children, label }) {
  return (
    <button type="button" onClick={onClick} className="btn-secondary flex items-center gap-2" aria-label={label}>
      {children}
    </button>
  );
}

export default function App() {
  const [birth, setBirth] = useState(() => savedSession?.birth ?? defaultBirth());
  const [chosenMode, setMode] = useState(() => savedSession?.mode ?? 'natal');
  // Second wheel beside the main one on wide screens: 'none', 'solar' or 'lunar'.
  const [second, setSecond] = useState(() => savedSession?.second ?? 'none');
  const [secondHover, setSecondHover] = useState(null);
  // Which chart the aspects table lists when there are two: 'main' or 'second'.
  const [aspectTarget, setAspectTarget] = useState('main');
  // A transit moment that was "now" (never moved by hand) is "now" again after a reload.
  const [transitMoment, setTransitMoment] = useState(() => (savedSession?.transitMoment ? restoreMoment(savedSession.transitMoment) : nowLocal()));
  // The second wheel's own moment once its date is changed; null while it follows the main one.
  const [secondOwnMoment, setSecondOwnMoment] = useState(() => (savedSession?.secondMoment ? restoreMoment(savedSession.secondMoment) : null));
  const [settings, setSettings] = useState(loadSettings);
  const [hover, setHover] = useState(null);
  const [tab, setTab] = useState(() => tabIdsOf(savedSession?.mode ?? 'natal')[0]);
  // The eclipse hovered in the Calendar tab, marked on the main wheel.
  const [eclipseMark, setEclipseMark] = useState(null);
  // A rectification candidate shown on the wheel: { birth (the chart it was made for), ms (the
  // candidate birth time), arc, contact: { method, mover, target } }. The client's own birth data stay.
  const [rectPreview, setRectPreview] = useState(null);
  const [dynamics, setDynamics] = useState({ step: 1, unit: 'day' });
  const [birthOpen, setBirthOpen] = useState(false);
  // false, or the settings tab to open on.
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [lang, setLang] = useState(loadLanguage);
  // Accounts: available only when the site runs with the Worker API (config is null otherwise).
  // undefined while loading, null without accounts (no server), else the server's auth config.
  const [authConfig, setAuthConfig] = useState(undefined);
  const [user, setUser] = useState(null);
  const [authOpen, setAuthOpen] = useState(false);
  // Why the sign-in window opened: 'modes' when a guest picked a chart beyond the natal one.
  const [authReason, setAuthReason] = useState(null);
  // Whether this browser was signed in last time: until the server answers, it decides whether the
  // chart opens locked, so a signed-in user's saved forecast does not flash to the natal chart.
  // Before the hint was first written (a browser from an older version), a saved forecast or second
  // wheel stands for it: only a signed-in user could have kept one.
  const [wasSignedIn] = useState(() => {
    try {
      const hint = localStorage.getItem(SIGNED_IN_KEY);
      if (hint !== null) return hint === '1';
    } catch {
      // Storage blocked: fall back to the saved session.
    }
    return (savedSession?.mode ?? 'natal') !== 'natal' || (savedSession?.second ?? 'none') !== 'none';
  });
  // A guest (accounts on, not signed in) gets only the natal chart; the other modes ask to sign in.
  const guest = !user && Boolean(authConfig);
  // Locked: what a guest sees — also while the server has not answered, unless this browser was signed in.
  const locked = guest || (authConfig === undefined && !wasSignedIn);
  // The chosen mode is kept and comes back after sign-in.
  const mode = locked ? 'natal' : chosenMode;
  // A locked mode clicked before the server answered: the sign-in window opens once it is known to be a guest.
  const [signInPending, setSignInPending] = useState(false);
  if (signInPending && authConfig !== undefined) {
    setSignInPending(false);
    if (guest) {
      setAuthReason('modes');
      setAuthOpen(true);
    }
  }
  // Whenever the shown chart changes — a click, or a mode kept while locked coming back after sign-in —
  // a tab the new mode lacks gives way to its first (tools in KEPT_TABS stay), and the hover is cleared.
  const [shownMode, setShownMode] = useState(mode);
  if (shownMode !== mode) {
    setShownMode(mode);
    if (tabIdsOf(mode) !== tabIdsOf(shownMode) && !KEPT_TABS.has(activeTabOf(shownMode, tab))) setTab(tabIdsOf(mode)[0]);
    setHover(null);
  }
  const [chartsOpen, setChartsOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  // Id of the user whose account settings have been loaded: only then are changes saved back,
  // so local values never overwrite the account's before it has been read.
  const [syncedUserId, setSyncedUserId] = useState(null);
  // The settings and language last read from or written to the account, as JSON.
  const syncedData = useRef(null);
  const syncReady = Boolean(user) && syncedUserId === user.id;
  // Saved clients (name + birth data) of the signed-in user, newest first; null while signed out.
  const [clientsOf, setClientsOf] = useState({ userId: null, list: [] });
  const clients = user && clientsOf.userId === user.id ? clientsOf.list : null;
  // Asteroids and Selena need data files that load after the first render.
  const [extrasLoaded, setExtrasLoaded] = useState(false);
  const t = (key, vars) => translate(lang, key, vars);
  const i18n = useMemo(() => ({ lang, setLang }), [lang]);

  useEffect(() => saveSettings(settings), [settings]);

  // Both at once: the session answer does not depend on the config, it is only ignored without accounts.
  // Retried while the server can't be reached, so a dropped request neither unlocks a guest nor hides sign-in.
  useEffect(() => {
    let cancelled = false;
    let timer;
    const load = (attempt) =>
      Promise.all([api.getConfig(), api.getSession()]).then(([config, session]) => {
        if (cancelled) return;
        // Both answers are needed: a config without the session would show a signed-in user as a guest.
        if (config === undefined || (config && session === undefined)) {
          timer = setTimeout(() => load(attempt + 1), Math.min(30000, 2000 * 2 ** attempt));
          return;
        }
        setAuthConfig(config);
        if (config) setUser(session);
      });
    load(0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, []);
  useEffect(() => {
    if (authConfig === undefined) return;
    try {
      localStorage.setItem(SIGNED_IN_KEY, user ? '1' : '0');
    } catch {
      // Private mode or blocked storage: the hint is only a convenience.
    }
  }, [user, authConfig]);

  // On sign-in: take the account's settings and language, or store the current ones in a new
  // account. Afterwards every change is saved to the account (debounced).
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    api
      .loadSettings()
      .then((data) => {
        if (cancelled) return;
        if (data?.settings) setSettings(normalizeSettings(data.settings));
        if (data?.lang && LANGUAGES.some((l) => l.id === data.lang)) setLang(data.lang);
        // What the account already holds, so loading it does not send it straight back.
        if (data?.settings) syncedData.current = JSON.stringify({ settings: normalizeSettings(data.settings), lang: data.lang });
        setSyncedUserId(user.id);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [user]);

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    api
      .listCharts()
      .then((list) => !cancelled && setClientsOf({ userId: user.id, list }))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [user]);

  const setClients = (update) => setClientsOf((c) => ({ ...c, list: update(c.list) }));

  /** Saves `b` as a client (updates it when it has a clientId); resolves to `b` with its clientId. */
  const saveClient = async (b) => {
    const { clientId, name } = b;
    const data = withoutClient(b);
    if (clientId) {
      // Keep what else the client holds (its events).
      const chartData = { ...clients?.find((c) => c.id === clientId)?.data, birth: data };
      const { updatedAt } = await api.updateChart(clientId, name, chartData);
      const saved = { id: clientId, name, data: chartData, updatedAt };
      setClients((list) => [saved, ...list.filter((c) => c.id !== clientId)]);
      return b;
    }
    const chart = await api.createChart(name, { birth: data });
    setClients((list) => [chart, ...list]);
    return { ...b, clientId: chart.id };
  };

  const syncTimer = useRef(null);
  useEffect(() => {
    if (!user || !syncReady) return;
    // Only real changes are written: the same settings again cost a database write for nothing.
    const body = JSON.stringify({ settings, lang });
    if (body === syncedData.current) return;
    clearTimeout(syncTimer.current);
    syncTimer.current = setTimeout(() => {
      api
        .saveSettings({ settings, lang })
        .then(() => (syncedData.current = body))
        .catch(() => {});
    }, 800);
    return () => clearTimeout(syncTimer.current);
  }, [user, syncReady, settings, lang]);

  /** Opens the sign-in window, with a note on why when a guest reaches for a members' feature. */
  const askSignIn = (reason = null) => {
    setAuthReason(reason);
    setAuthOpen(true);
  };

  /** Switches the chart; a guest gets the sign-in window instead of anything beyond the natal chart. */
  const changeMode = (id) => {
    // Locked: the pick is kept and shows after sign-in (or once the server confirms this browser's session).
    setMode(id);
    if (!locked || id === 'natal') return;
    if (guest) askSignIn('modes');
    else setSignInPending(true);
  };

  const signOut = async () => {
    await api.signOut().catch(() => {});
    setUser(null);
  };
  const deleteAccount = async () => {
    if (!window.confirm(t('account.deleteConfirm'))) return;
    try {
      await api.deleteAccount();
      setUser(null);
    } catch {
      window.alert(t('auth.error.generic'));
    }
  };
  useEffect(() => {
    extrasReady.then(setExtrasLoaded);
  }, []);
  useEffect(() => {
    let cancelled = false;
    currentPlace
      ?.then((found) => {
        if (cancelled) return;
        // Keep anything the user entered while the location was being detected.
        setBirth((b) =>
          b.placeKey === 'kyiv'
            ? { ...b, ...found, placeKey: null, utcOffset: offsetForZone(found.timeZone, b.date, b.time) }
            : b
        );
        // Transits without their own place start where the user is.
        setTransitMoment((m) => (m.latitude == null ? momentAt({ ...m, ...found, placeKey: null }, Date.now()) : m));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  useEffect(() => {
    saveLanguage(lang);
    document.documentElement.lang = lang;
  }, [lang]);
  useEffect(
    () => saveSession({ birth, mode: chosenMode, second, transitMoment, secondMoment: secondOwnMoment }),
    [birth, chosenMode, second, transitMoment, secondOwnMoment]
  );

  const hasTransitPlace = transitMoment.latitude != null;
  const transit = useMemo(() => placedMoment(transitMoment, birth), [transitMoment, birth]);
  const updateTransit = (m, live = false) => setTransitMoment({ ...(hasTransitPlace ? m : withoutPlace(m)), live });
  const transitNow = () => updateTransit(momentAt(transit, Date.now()), true);
  const stepTransit = (count) => updateTransit(shiftMoment(transit, count * dynamics.step, dynamics.unit));
  // Natal dynamics move the birth moment itself; nothing is saved until the birth form is submitted.
  const stepBirth = (count) => setBirth((b) => shiftMoment(b, count * dynamics.step, dynamics.unit));
  // "Now" replaces the open client with the chart of the current moment at the transit place
  // (the birth place unless transits have their own); the saved client itself stays as it is.
  const natalNow = () => setBirth(momentAt({ ...placeFields(transit), utcOffset: transit.utcOffset }, Date.now()));

  const { visible, weights, colors } = settings;

  // Additional objects switched on in the settings, as a stable string for memo dependencies.
  const extrasKey = EXTRA_OBJECTS.filter((o) => visible[o.id]).map((o) => o.id).join();
  const extras = useMemo(() => new Set(extrasKey ? extrasKey.split(',') : []), [extrasKey]);

  const { nodeType, lilithType } = settings;
  const pointTypes = useMemo(() => ({ nodeType, lilithType }), [nodeType, lilithType]);
  // What the forecast and search calculations depend on; colours, orbs and weights don't move planets.
  // A preview belongs to the chart it was opened from; opening another chart ends it.
  const preview = rectPreview?.birth === birth ? rectPreview : null;
  const chartBirth = useMemo(() => (preview ? momentAtOffset(birth, preview.ms) : birth), [preview, birth]);
  const directions = useMemo(
    () => (preview?.arc ? { arc: preview.arc, converse: false } : settings.directions),
    [preview, settings.directions]
  );
  const calcOptions = useMemo(
    () => ({ houseSystem: settings.houseSystem, pointTypes, directions }),
    [settings.houseSystem, pointTypes, directions]
  );

  const chartData = useMemo(
    () =>
      calculateNatal(
        { date: toUtcDate(chartBirth.date, chartBirth.time, chartBirth.utcOffset), latitude: chartBirth.latitude, longitude: chartBirth.longitude },
        settings.houseSystem,
        extras,
        pointTypes
      ),
    // extrasLoaded: recalculate once the data files arrive.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [chartBirth, settings.houseSystem, extras, pointTypes, extrasLoaded]
  );

  const { latitude: transitLat, longitude: transitLon } = transit;
  // Forecast methods draw an outer ring for the moment in the transit bar: transits at the
  // transit place, progressions and directions from the birth chart.
  const forecast = isForecast(mode) ? mode : null;
  // Solar and lunar returns replace the chart: the last return before the moment in the bar, at its place.
  const returnKind = RETURNS[mode] ? mode : null;
  const returnChart = useMemo(() => {
    if (!returnKind || !transitMoment.date) return null;
    const date = toUtcDate(transitMoment.date, transitMoment.time, transitMoment.utcOffset);
    if (Number.isNaN(date.getTime())) return null;
    const place = { latitude: transitLat, longitude: transitLon };
    return calculateReturn(chartData, returnKind, date, place, settings.houseSystem, extras, pointTypes);
  }, [returnKind, transitMoment, transitLat, transitLon, chartData, settings.houseSystem, extras, pointTypes]);
  // The returns around the one shown, for the picker in the date bar.
  const returnList = useMemo(
    () => (returnChart ? returnsAround(chartData, returnKind, returnChart.date, RETURN_LIST_SPAN[returnKind]) : null),
    [returnChart, chartData, returnKind]
  );
  // The return moment on the clock of its place.
  const returnMoment = returnChart && momentAt({ ...placeFields(transit), utcOffset: transit.utcOffset }, returnChart.date.getTime());
  // The chart in the middle of the wheel and in the tables: the birth chart or the return.
  const mainChart = returnChart ?? chartData;
  const returnAspectSettings = useMemo(() => ({ ...settings.aspects, ...settings.returnOrbPreset }), [settings.aspects, settings.returnOrbPreset]);
  const mainAspectSettings = returnKind ? returnAspectSettings : settings.aspects;

  const natalPlanets = useMemo(() => mainChart.planets.filter((p) => visible[p.id]), [mainChart, visible]);
  const natalAngles = useMemo(() => mainChart.angles.filter((p) => visible[p.id]), [mainChart, visible]);
  const natalPoints = useMemo(() => [...natalPlanets, ...natalAngles], [natalPlanets, natalAngles]);
  const natalAspects = useMemo(() => findAspects(natalPoints, mainAspectSettings), [natalPoints, mainAspectSettings]);

  // Every forecast point, for the planet table; the wheel and the aspects may leave out the transit angles.
  const transitAll = useMemo(() => {
    if (!forecast || !transitMoment.date) return null;
    const date = toUtcDate(transitMoment.date, transitMoment.time, transitMoment.utcOffset);
    if (Number.isNaN(date.getTime())) return null;
    const place = { latitude: transitLat, longitude: transitLon };
    return forecastPoints(forecast, chartData, date, place, calcOptions, extras).filter((p) => visible[p.id]);
  }, [forecast, transitMoment, transitLat, transitLon, chartData, visible, calcOptions, extras]);
  const transitPlanets = useMemo(
    () => transitAll && withoutTransitAngles(forecast, transitAll, settings.transitAngles),
    [transitAll, forecast, settings.transitAngles]
  );

  // Each forecast method has its own orb table and formula; the rest of the aspect settings is shared.
  const orbPreset = settings[ORB_PRESET_KEYS[forecast] ?? ORB_PRESET_KEYS.transit];
  const transitAspectSettings = useMemo(() => ({ ...settings.aspects, ...orbPreset }), [settings.aspects, orbPreset]);
  const transitAspects = useMemo(
    () => (transitPlanets ? withSeparating(findAspects(transitPlanets, transitAspectSettings, natalPoints), transitAspectSettings) : null),
    [transitPlanets, transitAspectSettings, natalPoints]
  );

  const isBiWheel = Boolean(transitPlanets);
  const visibleAspects = transitAspects ?? natalAspects;
  // Progressed lunation: where the progressed Moon stands in its cycle with the progressed Sun.
  const progressedSun = forecast === 'progressions' && transitPlanets?.find((p) => p.id === 'sun');
  const progressedMoon = forecast === 'progressions' && transitPlanets?.find((p) => p.id === 'moon');
  const lunation = progressedSun && progressedMoon ? lunationPhase(progressedSun, progressedMoon) : null;
  // Coming changes of sign and natal house: the progressed Moon's, or every directed point's.
  const ingresses = useMemo(() => {
    if (!transitPlanets || (forecast !== 'progressions' && forecast !== 'directions')) return null;
    const date = toUtcDate(transitMoment.date, transitMoment.time, transitMoment.utcOffset);
    if (forecast === 'directions') return directionIngresses(chartData, date, directions, transitPlanets);
    const moon = transitPlanets.find((p) => p.id === 'moon');
    return moon ? progressedMoonIngresses(chartData, date, moon) : null;
  }, [forecast, transitPlanets, transitMoment, chartData, directions]);

  // The second wheel shows any other mode for the same moment: the birth chart, a forecast ring
  // around it, or a solar or lunar return with its own houses (at the transit place).
  const wide = useSyncExternalStore(subscribeWide, isWide);
  // Only what the main wheel does not show already: not its own mode, and not the birth chart when
  // the main wheel is a forecast around it.
  const secondModes = MODES.filter((id) => id !== mode && !(forecast && id === 'natal'));
  const secondMode = !locked && wide && secondModes.includes(second) ? second : null;
  const birthPlanets = useMemo(() => chartData.planets.filter((p) => visible[p.id]), [chartData, visible]);
  const birthAngles = useMemo(() => chartData.angles.filter((p) => visible[p.id]), [chartData, visible]);
  const birthPoints = useMemo(() => [...birthPlanets, ...birthAngles], [birthPlanets, birthAngles]);
  // The second wheel's moment: its own once its date bar is used, else the main one.
  const secondRaw = secondOwnMoment ?? transitMoment;
  const secondTransit = useMemo(() => placedMoment(secondRaw, birth), [secondRaw, birth]);
  const updateSecond = (m, live = false) => setSecondOwnMoment({ ...(secondRaw.latitude != null ? m : withoutPlace(m)), live });
  const secondNow = () => updateSecond(momentAt(secondTransit, Date.now()), true);
  // One Dynamics step back or forward for the second wheel's own date.
  const stepSecond = (count) => updateSecond(shiftMoment(secondTransit, count * dynamics.step, dynamics.unit));
  const secondPreset = secondMode && settings[ORB_PRESET_KEYS[secondMode]];
  const secondView = useMemo(() => {
    if (!secondMode || !secondRaw.date) return null;
    const date = toUtcDate(secondRaw.date, secondRaw.time, secondRaw.utcOffset);
    if (Number.isNaN(date.getTime())) return null;
    const place = { latitude: secondTransit.latitude, longitude: secondTransit.longitude };
    if (RETURNS[secondMode]) {
      const chart = calculateReturn(chartData, secondMode, date, place, calcOptions.houseSystem, extras, pointTypes, secondMode);
      const planets = chart.planets.filter((p) => visible[p.id]);
      const angles = chart.angles.filter((p) => visible[p.id]);
      const points = [...planets, ...angles];
      const moment = momentAt({ ...placeFields(secondTransit), utcOffset: secondTransit.utcOffset }, chart.date.getTime());
      return { chart, planets, angles, ring: null, points, aspects: findAspects(points, returnAspectSettings), moment, isReturn: true };
    }
    const base = { chart: chartData, planets: birthPlanets, angles: birthAngles };
    if (secondMode === 'natal') return { ...base, ring: null, points: birthPoints, aspects: findAspects(birthPoints, settings.aspects), moment: chartBirth };
    const ringAll = forecastPoints(secondMode, chartData, date, place, calcOptions, extras).filter((p) => visible[p.id]);
    const ring = withoutTransitAngles(secondMode, ringAll, settings.transitAngles);
    const preset = { ...settings.aspects, ...secondPreset };
    // ringAll: every point, for the planet table; ring: the wheel and the aspects.
    return { ...base, ring, ringAll, points: ring, aspects: withSeparating(findAspects(ring, preset, birthPoints), preset), moment: secondTransit };
  }, [secondMode, secondRaw, secondTransit, chartData, chartBirth, calcOptions, settings.aspects, secondPreset, extras, pointTypes, visible, birthPlanets, birthAngles, birthPoints, returnAspectSettings, settings.transitAngles]);
  const secondReturnList = useMemo(
    () => (secondView?.isReturn ? returnsAround(chartData, secondMode, secondView.chart.date, RETURN_LIST_SPAN[secondMode]) : null),
    [secondView, chartData, secondMode]
  );
  // The aspects table can list the second chart instead: the main forecast to a return, or the second chart's own aspects.
  const secondTableAspects = useMemo(() => {
    if (!secondView) return null;
    if (secondView.isReturn && transitPlanets) {
      return withSeparating(findAspects(transitPlanets, transitAspectSettings, secondView.points), transitAspectSettings);
    }
    return secondView.aspects;
  }, [secondView, transitPlanets, transitAspectSettings]);
  const showSecondAspects = Boolean(secondTableAspects) && aspectTarget === 'second';
  const tableAspects = showSecondAspects ? secondTableAspects : visibleAspects;
  const tableTwoRings = showSecondAspects ? Boolean(secondView.ring || (secondView.isReturn && transitPlanets)) : isBiWheel;
  // A hover on a wheel stays in that wheel; a planet hovered in a table lights up both wheels.
  const hoverInWheel = (h) => setHover(h && { ...h, inWheel: true });
  const secondFocus = useMemo(() => {
    if (!secondView) return null;
    if (secondHover) return pointFocus(secondHover, secondView.aspects, secondView.planets);
    if (hover?.inWheel) return null;
    // A planet hovered in a table lights up the same object here.
    return sameObjectFocus(hover, [...secondView.planets, ...secondView.angles, ...(secondView.ring ?? [])], secondView.aspects);
  }, [secondHover, secondView, hover]);

  const balance = useMemo(() => calculateBalance(mainChart, weights), [mainChart, weights]);
  const chainCuspOrb = settings.chainCuspOrb;
  const dispositors = useMemo(() => calculateDispositors(mainChart, { cuspOrb: chainCuspOrb }), [mainChart, chainCuspOrb]);
  // Natal figures in the natal chart; under transits, the figures transits complete with natal planets.
  const transitPatternSettings = settings.transitPatterns;
  const { patterns, patternAspects } = useMemo(() => {
    if (!transitPlanets) return { patterns: findAspectPatterns(natalPlanets, natalAspects), patternAspects: natalAspects };
    if (!transitPatternSettings.enabled) return { patterns: [], patternAspects: [] };
    const found = findTransitPatterns(natalPlanets, natalAspects, transitPlanets, transitAspectSettings, transitPatternSettings.orb);
    return { patterns: found.patterns, patternAspects: found.aspects };
  }, [natalPlanets, natalAspects, transitPlanets, transitAspectSettings, transitPatternSettings]);

  // What to highlight on the wheel and in the tables for the current hover target.
  const focus = useMemo(() => {
    // With nothing hovered (a hover in the second wheel stays there), a previewed
    // rectification contact stays lit: its aspect line, or the planet and the house of a cusp.
    if (!hover && !secondHover && preview?.contact) {
      const { method, mover, target } = preview.contact;
      const moverKey = `${method}:${mover}`;
      if (target.startsWith('cusp')) return { planets: new Set([moverKey]), house: Number(target.slice(4)) - 1, aspects: new Set() };
      const aspect = visibleAspects.find((a) => a.a.key === moverKey && a.b.key === `natal:${target}`);
      return { planets: new Set([moverKey, `natal:${target}`]), aspects: new Set(aspect ? [aspect.id] : []) };
    }
    if (!hover) return null;
    if (hover.type === 'pattern') {
      const pattern = patterns[hover.index];
      if (!pattern) return null;
      const members = new Set(pattern.members.map((m) => m.key));
      return {
        planets: members,
        aspects: new Set(patternAspects.filter((a) => members.has(a.a.key) && members.has(a.b.key)).map((a) => a.id)),
      };
    }
    // The table may list the second chart's aspects; their ids can repeat the main chart's (both use natal keys in a return).
    return pointFocus(hover, hover.second ? secondTableAspects ?? [] : visibleAspects, natalPlanets);
  }, [hover, secondHover, preview, visibleAspects, secondTableAspects, natalPlanets, patternAspects, patterns]);

  const activeTab = activeTabOf(mode, tab);
  // When forecast aspects became or become exact and leave their orb: for the aspect table, or the
  // near-exact list in Dynamics. A second chart's forecast ring runs on its own date.
  const windowsMoment = activeTab === 'aspects' && showSecondAspects && secondView.ring ? secondTransit : transit;
  const aspectWindows = useMemo(() => {
    if (activeTab !== 'aspects' && activeTab !== 'dynamics') return null;
    const list = activeTab === 'aspects' ? tableAspects : visibleAspects.filter((a) => a.orb < 1);
    const date = toUtcDate(windowsMoment.date, windowsMoment.time, windowsMoment.utcOffset);
    if (Number.isNaN(date.getTime())) return null;
    const windows = new Map();
    for (const method of CONTACT_METHODS) {
      const own = list.filter((a) => a.a.ring === method);
      if (own.length === 0) continue;
      const items = own.map((a) => ({ mover: a.a.id, target: a.b.longitude, angle: a.angle, orb: a.allowed }));
      orbWindowsCached(chartData, method, items, date, calcOptions).forEach((w, i) => w && windows.set(own[i].id, w));
    }
    return windows;
  }, [activeTab, tableAspects, visibleAspects, windowsMoment, chartData, calcOptions]);
  // Transits draw only transit-to-natal aspects, so a hovered figure adds its missing lines
  // (natal pairs, transit-to-transit pairs) to the wheel.
  // With "contours" on, every transit figure stays drawn, not only the hovered one.
  const wheelAspects = useMemo(() => {
    if (!isBiWheel) return visibleAspects;
    let extra = [];
    if (transitPatternSettings.contours) {
      extra = patternAspects.filter((a) =>
        patterns.some((p) => p.members.some((m) => m.key === a.a.key) && p.members.some((m) => m.key === a.b.key))
      );
    } else if (hover?.type === 'pattern' && focus) {
      extra = patternAspects.filter((a) => focus.aspects.has(a.id));
    }
    const drawn = new Set(visibleAspects.map((a) => a.id));
    return [...visibleAspects, ...extra.filter((a) => !drawn.has(a.id))];
  }, [isBiWheel, hover, focus, visibleAspects, patternAspects, patterns, transitPatternSettings.contours]);

  const tabs = tabIdsOf(mode).map((id) => ({ id, label: t(`tab.${id}`), badge: id === 'patterns' ? patterns.length : undefined }));
  // The open client's life events, kept with its saved chart.
  const openClient = clients?.find((c) => c.id === birth.clientId);
  const clientEvents = openClient?.data.events ?? [];
  const saveEvents = async (events) => {
    const data = { ...openClient.data, events };
    const { updatedAt } = await api.updateChart(openClient.id, openClient.name, data);
    setClients((list) => list.map((c) => (c.id === openClient.id ? { ...c, data, updatedAt } : c)));
  };
  // A rectification contact on the wheel: the candidate time in place of the birth time, the method
  // (directions with that arc, or transits) at the event's moment, and the contact lit.
  const showContact = ({ ms, arc, event, contact }) => {
    setRectPreview({ birth, ms, arc: contact.method === 'directions' ? arc : null, contact });
    openEvent(event, contact.method);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  // An event opens the forecast (transits unless one is open) for its date and time at the transit place.
  const openEvent = (ev, method = forecast ?? 'transit') => {
    const time = ev.time || '12:00';
    changeMode(method);
    updateTransit({ ...transit, date: ev.date, time, utcOffset: transit.timeZone ? offsetForZone(transit.timeZone, ev.date, time) : transit.utcOffset });
  };
  // Aspect settings of every forecast method, for the aspect calendar.
  const { transitOrbPreset, progressionOrbPreset, directionOrbPreset } = settings;
  const forecastPresets = useMemo(
    () => ({
      transit: { ...settings.aspects, ...transitOrbPreset },
      progressions: { ...settings.aspects, ...progressionOrbPreset },
      directions: { ...settings.aspects, ...directionOrbPreset },
    }),
    [settings.aspects, transitOrbPreset, progressionOrbPreset, directionOrbPreset]
  );
  // A found contact opens its method at that moment.
  const openContact = (method, ms) => {
    changeMode(method);
    updateTransit(momentAt(transit, ms));
  };
  const houseSystem = HOUSE_SYSTEMS.find((h) => h.id === settings.houseSystem);

  // Under the wheel: steps through time (or ‹ return ›). The date, time and place themselves open
  // in a window from the line under the chart's title.
  // In the natal chart the steps move the birth moment itself, as in Dynamics.
  const forecastBar = mode === 'natal' ? (
    <StepBar dynamics={dynamics} onDynamicsChange={setDynamics} onStep={stepBirth} onNow={natalNow} />
  ) : (forecast || returnKind) && (
    <StepBar dynamics={dynamics} onDynamicsChange={setDynamics} onStep={stepTransit} onNow={transitNow}>
      {returnList && (
        <ReturnPicker
          kind={returnKind}
          dates={returnList}
          current={RETURN_LIST_SPAN[returnKind]}
          moment={transit}
          onPick={(date) => updateTransit(atReturn(transit, date))}
        />
      )}
    </StepBar>
  );
  const forecastMoment = (forecast || returnKind) && (
    <MomentButton method={mode} moment={transit} onChange={updateTransit} onPlaceChange={setTransitMoment} onNow={transitNow}>
      {mode === 'directions' && (
        <>
          <label className="field">
            <span>{t('directions.arc')}</span>
            <select
              className="input-sm"
              value={directions.arc}
              onChange={(e) => {
                setRectPreview((p) => p && { ...p, arc: null });
                setSettings((s) => ({ ...s, directions: { ...s.directions, arc: e.target.value } }));
              }}
            >
              {Object.keys(DIRECTION_ARCS).map((id) => (
                <option key={id} value={id}>{t(`directions.arc.${id}`)}</option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>{t('directions.direction')}</span>
            <select
              className="input-sm"
              value={directions.converse ? 'converse' : 'direct'}
              onChange={(e) => {
                setRectPreview((p) => p && { ...p, arc: null });
                setSettings((s) => ({ ...s, directions: { ...s.directions, converse: e.target.value === 'converse' } }));
              }}
            >
              <option value="direct">{t('directions.direct')}</option>
              <option value="converse">{t('directions.converse')}</option>
            </select>
          </label>
        </>
      )}
    </MomentButton>
  );

  return (
    <I18nContext.Provider value={i18n}>
    <div className="min-h-screen bg-[#F8FAFC] text-[#0F172A]">
      <header className="relative z-40 border-b border-slate-200/70 bg-white/80 backdrop-blur">
        <div className="mx-auto flex max-w-7xl 2xl:max-w-[1440px] flex-wrap items-center justify-between gap-4 px-4 py-4 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="lg:hidden">
              <MobileMenu
                modes={MODES}
                mode={mode}
                lockedModes={locked ? LOCKED_MODES : null}
                onModeChange={changeMode}
                user={user}
                accountsEnabled={Boolean(authConfig)}
                onData={() => setBirthOpen(true)}
                onCharts={() => setChartsOpen(true)}
                onSettings={() => setSettingsOpen('params')}
                onAbout={() => setAboutOpen(true)}
                onHelp={() => setHelpOpen(true)}
                onSignIn={() => askSignIn()}
                onSignOut={signOut}
                onDelete={deleteAccount}
              />
            </div>
            <div>
              <h1 className="flex items-center gap-2 font-display text-3xl font-semibold leading-none tracking-tight">
                <img src="/favicon.svg" alt="" className="h-8 w-8" />
                {APP_NAME}
              </h1>
              <p className="mt-1 flex flex-wrap gap-x-2 text-xs tracking-wide text-slate-500">
                <span>{t('app.subtitle')}</span>
                {/* On phones About and Privacy live in the slide-out menu. */}
                <span aria-hidden className="hidden lg:inline">·</span>
                <button type="button" className="hidden underline lg:inline decoration-slate-300 underline-offset-2 hover:text-slate-900" onClick={() => setHelpOpen(true)}>
                  {t('help.title')}
                </button>
                <span aria-hidden className="hidden lg:inline">·</span>
                <button type="button" className="hidden underline lg:inline decoration-slate-300 underline-offset-2 hover:text-slate-900" onClick={() => setAboutOpen(true)}>
                  {t('app.about')}
                </button>
                <span aria-hidden className="hidden lg:inline">·</span>
                <a href={`/privacy?lang=${lang}`} target="_blank" rel="noreferrer" className="hidden underline lg:inline decoration-slate-300 underline-offset-2 hover:text-slate-900">
                  {t('auth.privacy')}
                </a>
                {DONATE_URL && (
                  <>
                    <span aria-hidden className="hidden lg:inline">·</span>
                    <a href={DONATE_URL} target="_blank" rel="noreferrer" className="hidden items-center gap-1 underline lg:inline-flex decoration-slate-300 underline-offset-2 hover:text-slate-900">
                      <SparklesIcon />
                      {t('support.link')}
                    </a>
                  </>
                )}
              </p>
            </div>
          </div>
          <div className="hidden flex-wrap items-center gap-2 lg:flex">
            <div className="flex rounded-lg bg-slate-100 p-0.5 text-sm">
              {MODES.map((id) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => changeMode(id)}
                  title={locked && LOCKED_MODES.has(id) ? t('guest.modesTitle') : undefined}
                  className={`flex items-center gap-1 rounded-md px-3 py-1.5 transition ${mode === id ? 'bg-white font-semibold shadow-sm' : 'text-slate-600 hover:text-slate-900'}`}
                >
                  {t(`mode.${id}`)}
                  {locked && LOCKED_MODES.has(id) && (
                    <>
                      <LockIcon />
                      <span className="sr-only">{t('guest.modesTitle')}</span>
                    </>
                  )}
                </button>
              ))}
            </div>
            <IconButton onClick={() => setBirthOpen(true)} label={t('birth.title')}>
              <span aria-hidden>✎</span> {t('header.data')}
            </IconButton>
            {user && (
              <IconButton onClick={() => setChartsOpen(true)} label={t('clients.button')}>
                <span aria-hidden>☰</span> {t('clients.button')}
              </IconButton>
            )}
            <IconButton onClick={() => setSettingsOpen('params')} label={t('header.settings')}>
              <span aria-hidden>⚙</span> {t('header.settings')}
            </IconButton>
            <select className="input-sm" value={lang} onChange={(e) => setLang(e.target.value)} aria-label={t('app.language')}>
              {LANGUAGES.map((l) => (
                <option key={l.id} value={l.id}>{l.label}</option>
              ))}
            </select>
            {authConfig && (
              <AccountMenu
                user={user}
                onSignIn={() => askSignIn()}
                onCharts={() => setChartsOpen(true)}
                onSignOut={signOut}
                onDelete={deleteAccount}
              />
            )}
          </div>
        </div>
      </header>

      {/* With a second wheel both wheels share the top row and the tabs take the full width below. */}
      <main
        className={`mx-auto grid max-w-7xl 2xl:max-w-[1440px] grid-cols-[minmax(0,1fr)] gap-6 px-2 py-6 sm:px-6 ${
          secondView ? 'lg:grid-cols-2' : 'lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]'
        }`}
      >
        {/* Wheel Chart Component */}
        <section className={`card flex flex-col gap-4 p-3 sm:p-6 ${secondView ? '' : 'lg:sticky lg:top-6 lg:self-start'}`}>
          {/* Title line: the chart's name, its forecast moment beside it (as in the second card) and the
              house system; the birth or return data on the line under it. On a phone the moment drops
              under the data. Name and data both open the birth data, as "Data" in the header does. */}
          <div className="flex flex-wrap items-center gap-x-3 px-1">
            <button type="button" onClick={() => setBirthOpen(true)} className="order-1 min-w-0 truncate text-left font-display text-xl font-semibold">
              {returnMoment ? (
                <>
                  {t(`mode.${returnKind}`)}
                  {birth.name && ` · ${birth.name}`}
                </>
              ) : (
                birth.name || placeName(birth, t)
              )}
            </button>
            {forecastMoment && <div className="order-5 mt-2 min-w-0 basis-full sm:order-2 sm:mt-0 sm:flex-1 sm:basis-0">{forecastMoment}</div>}
            <div className="order-3 ml-auto flex shrink-0 items-center gap-3">
              {/* Opens the second wheel; which chart it shows is chosen in its own title. */}
              {wide && !secondView && !locked && (
                <button
                  type="button"
                  className="rounded-full bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:bg-slate-200"
                  onClick={() => setSecond(mode === 'solar' ? 'natal' : 'solar')}
                >
                  + {t('second.label')}
                </button>
              )}
              <div className="text-[11px] uppercase tracking-wider text-slate-400">{houseSystem && t(`houseSystem.${houseSystem.key}`)}</div>
            </div>
            <button type="button" onClick={() => setBirthOpen(true)} className="order-4 basis-full text-left text-xs tabular-nums text-slate-500">
              {returnMoment ? (
                <>
                  {placeName(transit, t)} · {formatDate(returnMoment.date, lang)} · {returnMoment.time} · {formatOffset(returnMoment.utcOffset)}
                </>
              ) : (
                <>
                  {birth.name && `${placeName(birth, t)} · `}
                  {formatDate(chartBirth.date, lang)} · {chartBirth.time} · {formatOffset(chartBirth.utcOffset)}
                  <span aria-hidden className="ml-1.5 text-slate-400">✎</span>
                </>
              )}
            </button>
          </div>

          {preview && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              <span>{t('rect.previewBanner', { time: chartBirth.time, recorded: birth.time })}</span>
              <button type="button" className="btn-ghost text-amber-900 underline decoration-amber-300 underline-offset-2" onClick={() => setRectPreview(null)}>
                {t('rect.previewBack', { time: birth.time })}
              </button>
            </div>
          )}


          <ChartWheel
            chartData={mainChart}
            planets={natalPlanets}
            angles={natalAngles}
            transitPlanets={transitPlanets}
            aspects={wheelAspects}
            elementColors={colors.elements}
            aspectColors={colors.aspects}
            hover={hover}
            focus={focus}
            onHover={hoverInWheel}
            mark={activeTab === 'calendar' ? eclipseMark : null}
            highContrast={settings.highContrast}
            smallGlyphs={wide}
          />
          {forecastBar}
          <Legend aspectColors={colors.aspects} t={t} />
          {isBiWheel && <TransitEvents method={forecast} patterns={patterns} aspects={patternAspects} hover={hover} onHover={setHover} />}
        </section>

        {secondView && (
          <section className="card flex flex-col gap-4 p-3 sm:p-6">
            {/* The card stretches to the main card's height so the two cards line up. The header is
                as tall as the main card's title and its line under it, so both wheels start level. */}
            <div className="min-h-11 px-1">
              <div className="flex items-center gap-2">
                {/* The title is the chart picker: any mode but the main one. Its moment sits on the same
                    line, so the second card's header is no taller than the main one's. */}
                <div className="relative -ml-2 inline-flex shrink-0 items-center">
                  <select aria-label={t('second.label')} className="select-title" value={secondMode} onChange={(e) => setSecond(e.target.value)}>
                    {secondModes.map((id) => (
                      <option key={id} value={id}>{t(`mode.${id}`)}</option>
                    ))}
                  </select>
                  <svg
                    aria-hidden
                    viewBox="0 0 24 24"
                    className="pointer-events-none absolute right-2 h-4 w-4 text-slate-500"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={2.2}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M6 9l6 6 6-6" />
                  </svg>
                </div>
                <div className="min-w-0 flex-1">
                  {secondMode !== 'natal' && (
                    <MomentButton method={secondMode} moment={secondTransit} onChange={updateSecond} onPlaceChange={setSecondOwnMoment} onNow={secondNow}>
                      {secondOwnMoment && (
                        <button type="button" className="btn-ghost mb-1" onClick={() => setSecondOwnMoment(null)}>
                          {t('second.sameMoment')}
                        </button>
                      )}
                    </MomentButton>
                  )}
                </div>
                <button
                  type="button"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-100 hover:text-slate-900"
                  onClick={() => setSecond('none')}
                  aria-label={t('second.close')}
                  title={t('second.close')}
                >
                  ✕
                </button>
              </div>
              {secondMode === 'natal' && (
                <div className="text-xs tabular-nums text-slate-500">
                  {placeName(secondView.moment, t)} · {formatDate(secondView.moment.date, lang)} · {secondView.moment.time} ·{' '}
                  {formatOffset(secondView.moment.utcOffset)}
                </div>
              )}
            </div>
            <ChartWheel
              chartData={secondView.chart}
              planets={secondView.planets}
              angles={secondView.angles}
              transitPlanets={secondView.ring}
              aspects={secondView.aspects}
              elementColors={colors.elements}
              aspectColors={colors.aspects}
              hover={secondHover}
              focus={secondFocus}
              onHover={setSecondHover}
              highContrast={settings.highContrast}
              smallGlyphs={wide}
            />
            {/* The second chart's date bar sits under its wheel like the main one, so both wheels start
                at the same height. Its date is its own once changed, until "same as main". */}
            {secondMode !== 'natal' && (
              <StepBar dynamics={dynamics} onDynamicsChange={setDynamics} onStep={stepSecond} onNow={secondNow}>
                {secondView.isReturn && (
                  <ReturnPicker
                    kind={secondMode}
                    dates={secondReturnList}
                    current={RETURN_LIST_SPAN[secondMode]}
                    moment={secondTransit}
                    onPick={(date) => updateSecond(atReturn(secondTransit, date))}
                  />
                )}
              </StepBar>
            )}
            <Legend aspectColors={colors.aspects} t={t} />
          </section>
        )}

        {/* Balance, planets, aspects and patterns as tabs */}
        <section id="chart-tabs" className={`@container card self-start scroll-mt-4 p-4 sm:p-6 ${secondView ? 'lg:col-span-2' : ''}`}>
          <Tabs tabs={tabs} active={activeTab} onChange={setTab} className="-mt-2 mb-5" />
          {activeTab === 'balance' && <BalancePanel balance={balance} dispositors={dispositors} cuspOrb={chainCuspOrb} planets={mainChart.planets} elementColors={colors.elements} />}
          {activeTab === 'dynamics' && (
            <DynamicsPanel
              natal={!isBiWheel}
              moment={mode === 'natal' ? birth : transit}
              dynamics={dynamics}
              onDynamicsChange={setDynamics}
              onStep={mode === 'natal' ? stepBirth : stepTransit}
              onNow={mode === 'natal' ? natalNow : transitNow}
              aspects={visibleAspects}
              aspectColors={colors.aspects}
              lunation={lunation}
              ingresses={ingresses}
              windows={aspectWindows}
              showPlace={mode !== 'progressions' && mode !== 'directions'}
            />
          )}
          {activeTab === 'planets' && (
            <PlanetTable
              points={natalPoints}
              mainLabel={returnKind ?? 'natal'}
              secondPoints={secondMode === 'natal' && !returnKind ? null : (secondView?.ringAll ?? secondView?.points)}
              secondLabel={secondMode}
              transitPlanets={transitAll}
              focus={focus}
              onHover={setHover}
            />
          )}
          {activeTab === 'aspects' && (
            <>
              {secondTableAspects && (
                <div className="mb-4 flex items-center gap-3 text-sm">
                  <span className="text-slate-500">{t('second.aspectsOf')}</span>
                  <div className="flex rounded-lg bg-slate-100 p-1">
                    {['main', 'second'].map((id) => (
                      <button
                        key={id}
                        type="button"
                        aria-pressed={aspectTarget === id}
                        onClick={() => setAspectTarget(id)}
                        className={`rounded-md px-3 py-1 transition ${aspectTarget === id ? 'bg-white font-semibold shadow-sm' : 'text-slate-600 hover:text-slate-900'}`}
                      >
                        {t(`mode.${id === 'main' ? mode : secondMode}`)}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <AspectTable
                aspects={tableAspects}
                aspectColors={colors.aspects}
                isBiWheel={tableTwoRings}
                focus={focus}
                windows={aspectWindows}
                moment={windowsMoment}
                onHover={showSecondAspects ? (h) => setHover(h && { ...h, second: true }) : setHover}
              />
            </>
          )}
          {activeTab === 'search' && (
            <SearchPanel
              natal={chartData}
              points={birthPoints}
              moment={transit}
              extras={extras}
              options={calcOptions}
              defaultMethod={forecast}
              aspectColors={colors.aspects}
              onPick={openContact}
            />
          )}
          {activeTab === 'calendar' && (
            <CalendarPanel
              natal={chartData}
              points={birthPoints}
              moment={transit}
              extras={extras}
              presets={forecastPresets}
              options={calcOptions}
              defaultMethod={forecast}
              aspectColors={colors.aspects}
              onOpen={openContact}
              onEclipseHover={setEclipseMark}
            />
          )}
          {activeTab === 'events' && (
            <EventsPanel
              events={clientEvents}
              saved={Boolean(openClient)}
              signedIn={Boolean(user)}
              onSave={saveEvents}
              onOpen={openEvent}
              onSaveClient={() => setChartsOpen(true)}
            />
          )}
          {activeTab === 'events' && openClient && clientEvents.length > 0 && (
            <div className="mt-6">
              <RectificationPanel
                key={openClient.id}
                birth={birth}
                events={clientEvents}
                houseSystem={settings.houseSystem}
                onShow={showContact}
              />
            </div>
          )}
          {activeTab === 'patterns' && (
            <PatternsPanel
              method={forecast}
              patterns={patterns}
              hover={hover}
              onHover={setHover}
              transitSettings={isBiWheel ? transitPatternSettings : null}
              onTransitSettingsChange={(transitPatterns) => setSettings((s) => ({ ...s, transitPatterns }))}
            />
          )}
        </section>
      </main>

      <BirthModal
        open={birthOpen}
        onClose={() => setBirthOpen(false)}
        birth={birth}
        onSubmit={setBirth}
        clients={clients}
        onSaveClient={saveClient}
      />
      {/* Remounted on each opening so it starts on the requested tab. */}
      <SettingsModal
        key={settingsOpen || 'closed'}
        open={Boolean(settingsOpen)}
        initialTab={settingsOpen || 'params'}
        onClose={() => setSettingsOpen(false)}
        settings={settings}
        onChange={setSettings}
      />
      {helpOpen && (
        <Suspense fallback={null}>
          <HelpModal
            open
            onClose={() => setHelpOpen(false)}
            onOpenSettings={setSettingsOpen}
            onOpenMode={changeMode}
            accountsEnabled={authConfig !== null}
            onOpenTab={(id) => {
              setTab(id);
              document.getElementById('chart-tabs')?.scrollIntoView({ behavior: 'smooth' });
            }}
          />
        </Suspense>
      )}
      <AuthModal open={authOpen} reason={authReason} onClose={() => setAuthOpen(false)} google={Boolean(authConfig?.google)} turnstile={authConfig?.turnstile ?? null} onSignedIn={setUser} />
      <AboutModal open={aboutOpen} onClose={() => setAboutOpen(false)} user={user} turnstile={authConfig?.turnstile ?? null} />
      <ClientsModal
        open={chartsOpen}
        onClose={() => setChartsOpen(false)}
        birth={birth}
        clients={clients}
        onSave={saveClient}
        onDeleted={(id) => {
          setClients((list) => list.filter((c) => c.id !== id));
          // The chart on screen stays, it just is no longer a saved client.
          setBirth((current) => (current.clientId === id ? withoutClient(current) : current));
        }}
        onOpen={setBirth}
      />
    </div>
    </I18nContext.Provider>
  );
}
