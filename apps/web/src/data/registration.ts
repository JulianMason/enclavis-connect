/* An app of your own, for the few providers that will not register Connect.
 *
 * Almost every service registers Connect for itself the first time it is
 * knocked on, and nobody has to do anything. A handful will not. They want an
 * OAuth client that belongs to you, made on their own site, and until one
 * exists there is no way in.
 *
 * This lives beside connections rather than in a page of its own. A second
 * app registry with its own list, its own add button and its own way of
 * taking things away would be a second lifecycle for the same fact, and the
 * two would disagree the first time either changed. What a provider needs to
 * let you in is part of getting into that provider.
 *
 * The one rule the copy has to keep: Connect never collects a client secret,
 * so nothing on any of these screens may say it holds one. */

/** Which kind of OAuth client the provider will accept.
 *
 *  A public client proves nothing but itself, so it is safe to keep on a Mac
 *  and safe to show. A confidential client is only a client because of the
 *  secret behind it, and Connect has no server to keep that secret on. Saying
 *  so is the whole reason this word exists: a client ID pasted into a
 *  confidential provider is a registration that will be refused at the door,
 *  and offering the box would be Connect pretending otherwise. */
export type ClientKind = "public" | "confidential";

/** One box the certified adapter for this provider will actually read.
 *
 *  The list is per provider and is short on purpose. A generic registration
 *  form with client id, secret, scopes and a token address takes four answers
 *  and can use one of them, and the other three become settings nothing
 *  reads. */
export interface ClientField {
  id: string;
  label: string;
  /** What it is and where on the provider's page to find it. */
  note: string;
  placeholder: string;
}

/** What a provider needs before anything can sign in. */
export interface ClientNeed {
  service: string;
  kind: ClientKind;
  /** Why this provider, and not the other two thousand. */
  why: string;
  /** The exact address to paste into the provider's redirect box. Wrong by one
   *  character and the sign in fails on the provider's page, with the
   *  provider's own error, which is the worst place to find out. */
  redirect: string;
  /** Where on the provider's site the app is made. */
  where: string;
  /** The provider's own steps, in the provider's own order. */
  guide: string[];
  /** Only what the certified adapter supports. Empty on a provider Connect
   *  cannot support at all, because there is nothing honest to ask for. */
  fields: ClientField[];
}

/** The registration you made, once it exists. There is no secret here and
 *  there was never a box for one. */
export interface ClientHeld {
  id: string;
  /** Which provider account the app was made under. */
  who: string;
  made: string;
}

export const NEEDS_CLIENT: Record<string, ClientNeed> = {
  Slack: {
    service: "Slack",
    kind: "public",
    why: "Slack will not register Connect for everybody. Every workspace signs in through an app made in that workspace, so this one has to be yours.",
    redirect: "https://connect.enclavis.local/oauth/slack/return",
    where: "api.slack.com, under Your Apps",
    guide: [
      "Open api.slack.com and choose Create New App, from scratch.",
      "Name it whatever you like and pick the workspace you want Connect to reach.",
      "Open OAuth and Permissions and add the redirect address below, exactly as it reads.",
      "Save it. Slack shows a Client ID on the Basic Information page.",
    ],
    fields: [{
      id: "client",
      label: "Client ID",
      note: "The one on Slack's Basic Information page. It is public, and Slack shows it to anyone who signs in.",
      placeholder: "3948210177984.8821049921ec21",
    }],
  },
  Zoom: {
    service: "Zoom",
    kind: "confidential",
    why: "Zoom only accepts apps that prove themselves with a secret kept on a server. Connect has no server, so there is nowhere to keep one.",
    redirect: "https://connect.enclavis.local/oauth/zoom/return",
    where: "marketplace.zoom.us, under Develop",
    guide: [],
    fields: [],
  },
};

export const clientNeed = (service: string): ClientNeed | undefined => NEEDS_CLIENT[service];

/** Whether Connect can finish this registration at all. A provider that will
 *  only take a confidential client is unavailable, and the screens say so
 *  rather than taking a client ID that will be refused later. */
export const canRegister = (need: ClientNeed): boolean =>
  need.kind === "public" && need.fields.length > 0;
