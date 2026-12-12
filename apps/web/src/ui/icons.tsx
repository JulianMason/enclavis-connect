import { useState, type ReactNode } from "react";

import { markUrl } from "./marks";

export const ICONS: Record<string, ReactNode> = {
  /* The Enclavis mark, drawn like every other icon: it stands for Enclavis chat wherever that caller is listed. */
  enclavis: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.4 L20.6 6.7 V17.3 L12 21.6 L3.4 17.3 V6.7 Z" strokeLinejoin="round" /><circle cx="12" cy="12" r="2.9" /><circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" /></svg>,
  models: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 L13.8 10.2 L21 12 L13.8 13.8 L12 21 L10.2 13.8 L3 12 L10.2 10.2 Z" /></svg>,
  connections: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="7.5" cy="7.5" r="3.2" /><circle cx="16.5" cy="16.5" r="3.2" /><path d="M9.8 9.8 L14.2 14.2" /></svg>,
  agents: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="3.5" /><path d="M8 10.6 L10.4 13 L8 15.4" /><path d="M13.2 15.4 H16.6" /></svg>,
  usage: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 19 V13" /><path d="M12 19 V5.5" /><path d="M19 19 V9.5" /></svg>,
  activity: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4.6 6.4 H4.7" /><path d="M8.6 6.4 H19.4" /><path d="M4.6 12 H4.7" /><path d="M8.6 12 H19.4" /><path d="M4.6 17.6 H4.7" /><path d="M8.6 17.6 H15" /></svg>,
  /* One bell, upright and quiet. The count beside it is the whole of the
     alarm; a shaking bell would be a control shouting at somebody who has
     already read it. */
  bell: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6.2 16.4 V10.8 A5.8 5.8 0 0 1 17.8 10.8 V16.4 L19.4 18.6 H4.6 Z" /><path d="M10.2 18.6 A1.9 1.9 0 0 0 13.8 18.6" /></svg>,
  warn: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.4" /><path d="M12 7.8 V12.8" /><path d="M12 16 V16.2" /></svg>,
  info: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.4" /><path d="M12 11.2 V16.2" /><path d="M12 7.8 V8" /></svg>,
  done: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.4" /><path d="M8.4 12.2 L10.9 14.7 L15.6 9.6" /></svg>,
  back: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M14.2 5.8 L8 12 L14.2 18.2" /></svg>,
  dots: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12 H6.1" /><path d="M12 12 H12.1" /><path d="M18 12 H18.1" /></svg>,
  dotsUp: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 6 V6.1" /><path d="M12 12 V12.1" /><path d="M12 18 V18.1" /></svg>,
  twist: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M9.8 5.8 L16 12 L9.8 18.2" /></svg>,
  /* A month: the block of days, the two rings the page hangs on, and the line
     under the name of the month. */
  calendar: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3.8" y="5.6" width="16.4" height="14.6" rx="2.4" /><path d="M3.8 10 H20.2" /><path d="M8.4 3.6 V7" /><path d="M15.6 3.6 V7" /></svg>,
  /* A program with no mark of its own, running on this Mac. It must not be the
     four point star, because that star is already Gemini's face. */
  engine: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3.6" y="3.6" width="16.8" height="16.8" rx="4" /><rect x="9.2" y="9.2" width="5.6" height="5.6" rx="1.6" /></svg>,
  key: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="9" r="3.8" /><path d="M11.7 11.7 L19 19" /><path d="M16.2 16.2 L14.4 18" /></svg>,
  home: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.4 L19.4 7.4 V16.6 L12 20.6 L4.6 16.6 V7.4 Z" /><circle cx="12" cy="12" r="2.6" /></svg>,
  trust: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.6 L19 6.4 V11.6 C19 15.8 16.2 18.8 12 20.4 C7.8 18.8 5 15.8 5 11.6 V6.4 Z" /><path d="M9 12 L11.2 14.2 L15.2 10" /></svg>,
  tools: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M14.6 4.2 A4.4 4.4 0 0 0 9.8 10 L4.4 15.4 A1.9 1.9 0 0 0 7.1 18.1 L12.5 12.7 A4.4 4.4 0 0 0 18.3 7.9 L15.6 10.6 L13.4 10.1 L12.9 7.9 Z" /></svg>,
  gear: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8.4 H10" /><path d="M14 8.4 H20" /><circle cx="12" cy="8.4" r="2.2" /><path d="M4 15.6 H8" /><path d="M12 15.6 H20" /><circle cx="10" cy="15.6" r="2.2" /></svg>,
  /* The open web: a globe, ruled like the other round marks. */
  phone: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="6.4" y="2.8" width="11.2" height="18.4" rx="2.8" /><path d="M10.6 17.8 H13.4" /></svg>,
  browser: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.4" /><path d="M3.6 12 H20.4" /><path d="M12 3.6 C8.6 7 8.6 17 12 20.4" /><path d="M12 3.6 C15.4 7 15.4 17 12 20.4" /></svg>,
  find: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.6" cy="10.6" r="5.6" /><path d="M14.8 14.8 L19.4 19.4" /></svg>,
  plus: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5.6 V18.4" /><path d="M5.6 12 H18.4" /></svg>,
  close: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6.6 6.6 L17.4 17.4" /><path d="M17.4 6.6 L6.6 17.4" /></svg>,
  minus: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5.6 12 H18.4" /></svg>,
  /* A skill is a written way of working, so it wears a page with the steps
     ruled on it. It must not be a book or a scroll, which read as reading
     rather than as doing. */
  skills: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="3.4" width="14" height="17.2" rx="2.6" /><path d="M8.6 8.4 H15.4" /><path d="M8.6 12 H15.4" /><path d="M8.6 15.6 H12.6" /></svg>,
  /* A package is other pieces handed over in one lid. A plain box with a seam
     across it says that; a cube in perspective says storage. */
  packages: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3.4" y="7" width="17.2" height="13.6" rx="2.4" /><path d="M3.4 11.4 H20.6" /><path d="M12 11.4 V20.6" /><path d="M8.2 7 L12 3.4 L15.8 7" /></svg>,
  /* Stop and start are one switch, so they are one glyph. */
  power: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.6 V11.4" /><path d="M17.6 6.6 A8 8 0 1 1 6.4 6.6" /></svg>,
  /* Auto, Light or Dark: one disc, half lit. */
  appearance: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.4" /><path d="M12 3.6 V20.4" /><path d="M12 7.2 H15.6" /><path d="M12 10.8 H18.6" /><path d="M12 14.4 H18.4" /><path d="M12 18 H15.4" /></svg>,
  touch: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5.6 9 A7.2 7.2 0 0 1 18.8 11.2 V13.2" /><path d="M8.6 19.4 A10 10 0 0 0 9.4 14.6 V12 A2.6 2.6 0 0 1 14.6 12 V14 A12 12 0 0 1 13.6 19.6" /><path d="M5.2 12.6 V14.2 A10 10 0 0 1 4.6 16.8" /><path d="M17.6 17.4 A14 14 0 0 0 18.4 15.6" /></svg>,
  restart: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12 A8 8 0 1 1 17.2 5.9" /><path d="M20 4.4 V10 H14.4" /></svg>,
  who: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8.4" r="3.6" /><path d="M5.2 20 A7.2 7.2 0 0 1 18.8 20" /></svg>,
  doctor: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3.4 12 H8 L10.2 6.6 L13.8 17.4 L16 12 H20.6" /></svg>,
  bin: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4.6 6.8 H19.4" /><path d="M9.6 6.8 V4.6 H14.4 V6.8" /><path d="M6.6 6.8 L7.6 19.6 H16.4 L17.4 6.8" /></svg>,
  down: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5.8 9.4 L12 15.6 L18.2 9.4" /></svg>,
  /* Something quietly waiting to be taken, not something wrong. */
  /* Usage: a card sent out of its box, a list narrowed line by line, and a column cut into layers. */
  share: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.8 V14.2" /><path d="M8.2 7.6 L12 3.8 L15.8 7.6" /><path d="M8 10.6 H6.4 A2 2 0 0 0 4.4 12.6 V18.4 A2 2 0 0 0 6.4 20.4 H17.6 A2 2 0 0 0 19.6 18.4 V12.6 A2 2 0 0 0 17.6 10.6 H16" /></svg>,
  filter: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4.6 7 H19.4" /><path d="M7.4 12 H16.6" /><path d="M10.2 17 H13.8" /></svg>,
  layers: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4.2 L19.8 8.4 L12 12.6 L4.2 8.4 Z" strokeLinejoin="round" /><path d="M4.2 12.2 L12 16.4 L19.8 12.2" /><path d="M4.2 16 L12 20.2 L19.8 16" /></svg>,
  fresh: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4 V14.6" /><path d="M7.6 10.2 L12 14.6 L16.4 10.2" /><path d="M4.6 19.4 H19.4" /></svg>,
  clock: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.2" /><path d="M12 7.6 V12 L15 14" /></svg>,
  offline: <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4 L20 20" /><path d="M3.2 9.4 A14 14 0 0 1 8.4 6.3" /><path d="M20.8 9.4 A14 14 0 0 0 13.6 5.9" /><path d="M7 13.4 A9 9 0 0 1 9.9 11.6" /><path d="M17 13.4 A9 9 0 0 0 15.2 12.2" /><path d="M12 18.6 V18.8" /></svg>,
};

/** Anything a row can wear on its left. */
export interface Marked {
  mark?: string | undefined;
  logo?: string | undefined;
  icon?: string | undefined;
}

const PublishedMark = ({ file, icon }: { file: string; icon: ReactNode }) => {
  const [failed, setFailed] = useState(false);
  return failed
    ? icon
    : <img className="mark" src={markUrl(file)} alt="" loading="lazy" onError={() => setFailed(true)} />;
};

/* One mark, whatever the thing turned out to have: the mark the service
   published, in its own colours, then the flat mark Connect carries, then the
   icon of its section, which a mark that fails to load gives way to as well.
   Written once, worn by every list in the app, so nothing is ever blank. */
/* A url inside a custom property resolves against the stylesheet that reads
   it, not the page, so the address is rooted here. */
export const Logo = ({ file }: { file: string }) => (
  <span className="logo" style={{ "--src": `url(/vendor/logos/${file})` } as React.CSSProperties} />
);

export const markIn = (item: Marked): ReactNode => {
  const icon = ICONS[item.icon || "connections"];
  if (item.mark) return <PublishedMark file={item.mark} icon={icon} />;
  if (item.logo) return <Logo file={item.logo} />;
  return icon;
};
