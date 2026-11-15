import type { Icon as PhosphorIcon } from "@phosphor-icons/react";
import { ArrowClockwiseIcon } from "@phosphor-icons/react/ArrowClockwise";
import { ArticleIcon } from "@phosphor-icons/react/Article";
import { BellIcon } from "@phosphor-icons/react/Bell";
import { CalendarBlankIcon } from "@phosphor-icons/react/CalendarBlank";
import { CaretDownIcon } from "@phosphor-icons/react/CaretDown";
import { CaretLeftIcon } from "@phosphor-icons/react/CaretLeft";
import { CaretRightIcon } from "@phosphor-icons/react/CaretRight";
import { ChartBarIcon } from "@phosphor-icons/react/ChartBar";
import { CheckCircleIcon } from "@phosphor-icons/react/CheckCircle";
import { CpuIcon } from "@phosphor-icons/react/Cpu";
import { DotsThreeIcon } from "@phosphor-icons/react/DotsThree";
import { DotsThreeVerticalIcon } from "@phosphor-icons/react/DotsThreeVertical";
import { DownloadSimpleIcon } from "@phosphor-icons/react/DownloadSimple";
import { InfoIcon } from "@phosphor-icons/react/Info";
import { KeyIcon } from "@phosphor-icons/react/Key";
import { LinkSimpleIcon } from "@phosphor-icons/react/LinkSimple";
import { ListBulletsIcon } from "@phosphor-icons/react/ListBullets";
import { MinusIcon } from "@phosphor-icons/react/Minus";
import { PackageIcon } from "@phosphor-icons/react/Package";
import { PlusIcon } from "@phosphor-icons/react/Plus";
import { PowerIcon } from "@phosphor-icons/react/Power";
import { PulseIcon } from "@phosphor-icons/react/Pulse";
import { SlidersHorizontalIcon } from "@phosphor-icons/react/SlidersHorizontal";
import { StarFourIcon } from "@phosphor-icons/react/StarFour";
import { TerminalWindowIcon } from "@phosphor-icons/react/TerminalWindow";
import { TrashIcon } from "@phosphor-icons/react/Trash";
import { UserIcon } from "@phosphor-icons/react/User";
import { WarningCircleIcon } from "@phosphor-icons/react/WarningCircle";
import { WifiSlashIcon } from "@phosphor-icons/react/WifiSlash";
import { XIcon } from "@phosphor-icons/react/X";
import { useState, type ReactNode } from "react";

import { markUrl } from "./marks";

/* Every icon in the app is Phosphor at the regular weight: its 16 unit stroke
   on a 256 grid is the 1.5 on 24 the app was drawn at. The place an icon sits
   sets its size, and the text around it sets its colour. */
export const Icon = ({ of: Glyph }: { of: PhosphorIcon }) => <Glyph className="icon" weight="regular" aria-hidden="true" />;

export const ICONS: Record<string, ReactNode> = {
  models: <Icon of={StarFourIcon} />,
  connections: <Icon of={LinkSimpleIcon} />,
  agents: <Icon of={TerminalWindowIcon} />,
  usage: <Icon of={ChartBarIcon} />,
  activity: <Icon of={ListBulletsIcon} />,
  /* One bell, upright and quiet. The count beside it is the whole of the
     alarm; a shaking bell would be a control shouting at somebody who has
     already read it. */
  bell: <Icon of={BellIcon} />,
  warn: <Icon of={WarningCircleIcon} />,
  info: <Icon of={InfoIcon} />,
  done: <Icon of={CheckCircleIcon} />,
  back: <Icon of={CaretLeftIcon} />,
  dots: <Icon of={DotsThreeIcon} />,
  dotsUp: <Icon of={DotsThreeVerticalIcon} />,
  twist: <Icon of={CaretRightIcon} />,
  calendar: <Icon of={CalendarBlankIcon} />,
  /* A program with no mark of its own, running on this Mac. It must not be the
     four point star, because that star is already Gemini's face. */
  engine: <Icon of={CpuIcon} />,
  key: <Icon of={KeyIcon} />,
  gear: <Icon of={SlidersHorizontalIcon} />,
  plus: <Icon of={PlusIcon} />,
  close: <Icon of={XIcon} />,
  minus: <Icon of={MinusIcon} />,
  /* A skill is a written way of working, so it wears a page with the steps
     ruled on it. It must not be a book or a scroll, which read as reading
     rather than as doing. */
  skills: <Icon of={ArticleIcon} />,
  packages: <Icon of={PackageIcon} />,
  /* Stop and start are one switch, so they are one glyph. */
  power: <Icon of={PowerIcon} />,
  restart: <Icon of={ArrowClockwiseIcon} />,
  who: <Icon of={UserIcon} />,
  doctor: <Icon of={PulseIcon} />,
  bin: <Icon of={TrashIcon} />,
  down: <Icon of={CaretDownIcon} />,
  /* Something quietly waiting to be taken, not something wrong. */
  fresh: <Icon of={DownloadSimpleIcon} />,
  offline: <Icon of={WifiSlashIcon} />,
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
