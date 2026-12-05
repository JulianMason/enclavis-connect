# Sharing skills, tools and sets

You can publish your skills, built tools and Connect sets from a plain Git repository or any https website. Other people add them by address. There is no Enclavis server or registry in between: Connect reads your repository or site directly, pins what it read by commit or by checksum, and nothing runs until the person who adds it says so.

## The repository

```text
my-connect-share/
  README.md                  what is here, and your set fingerprint
  index.json                 the discovery index for your skills
  skills/
    weekly-report/
      SKILL.md
    meeting-notes/
      SKILL.md
      template.md
  tools/
    invoice-lookup/
      tool.json
      main.js
  sets/
    team-tools.json          a signed set from enclavis-connect sets export
```

- **Skills.** One folder for each skill, named as the skill. `SKILL.md` follows the Agent Skills format: it starts with `---`, then `name` and `description`, then `---`. The `name` must match the folder name: lower case letters, digits and single hyphens, at most 64 characters.
- **Tools.** One folder for each built tool, the same folder `connect create` makes. `tool.json` holds the name, description, inputSchema, class, hosts and connections. `main.js` is the tool. Every file must be text. A connection is named by its label, so the person who adds the tool needs a connection with that label.
- **Sets.** A set is one signed file that holds tool sources, model connections, built tools, skills, toolkits and model routes. It holds no key or password.

## How people add them

### Skills from GitHub, pinned by commit

```sh
enclavis-connect skills add-github you/my-connect-share skills <commit>
enclavis-connect skills install <source> weekly-report
enclavis-connect skills live <skill> <digest>
```

`skills add-github` answers with the source. `skills list` shows each skill and the digest to make live.

Connect reads the repository at that commit and checks each file against its Git object id. Give a full commit id to pin it exactly. With a branch or tag name, Connect pins the commit the name points to when it reads it, and `skills check <source>` reads it again later. Any skill folder in the repository can hold more than one file. A new skill waits until the person makes it live.

### Skills from an address, pinned by checksum

`enclavis-connect skills add-address <address>` reads one of these:

- the address of one `SKILL.md`;
- the address of an `index.json`;
- a site address, where Connect looks for `/.well-known/agent-skills/index.json`, then `/.well-known/skills/index.json`.

The index uses the Agent Skills discovery format, version 0.2.0:

```json
{
  "$schema": "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
  "skills": [
    {
      "name": "weekly-report",
      "description": "Writes the weekly report from the week's notes.",
      "type": "skill-md",
      "url": "skills/weekly-report/SKILL.md",
      "digest": "sha256:<the SHA-256 of that SKILL.md>"
    }
  ]
}
```

- `url` is read from where the index is, and must be on the same host. Connect does not follow an address on another host.
- `digest` is required. Get it with `shasum -a 256 skills/weekly-report/SKILL.md` and put `sha256:` before it. Connect refuses a `SKILL.md` that does not match and installs nothing.
- Connect also pins the index itself by its checksum.
- Version 0.2.0 carries one `SKILL.md` for each skill. Connect lists other types but does not install them yet. For a skill with more files, use GitHub as above.

To pin by commit and checksum at once, point at the raw file at one commit: `https://raw.githubusercontent.com/you/my-connect-share/<commit>/index.json`.

Connect still reads an index in the older format, with no `$schema` and a `files` list for each skill, but that format has no checksums. Use version 0.2.0.

### Tools from GitHub, pinned by commit

```sh
enclavis-connect tools add-github you/my-connect-share tools/invoice-lookup <commit> --for <agent>
```

The tool arrives as a proposal, pinned to the commit, and waits until the person makes it live, whatever Review says. `enclavis-connect tools check invoice-lookup` reads the folder again. A new commit becomes a new version that waits the same way.

### Sets, pinned by owner key

You make the file:

```sh
enclavis-connect sets export "Team tools" --out sets/team-tools.json
enclavis-connect sets list
```

`sets list` shows your owner fingerprint, 16 characters in four groups. Put it in your README, so people can check that the set comes from you.

The other person downloads the file and reads the plan first:

```sh
enclavis-connect sets preview team-tools.json
enclavis-connect sets import team-tools.json --key-file <ref>=<file> --yes
```

- The plan names the owner fingerprint. If it is not the one in your README, do not import.
- Connect refuses a set whose signature does not match, and a set older than one already imported.
- The person signs each connection in with their own key. Each key is read from a file, so it never shows in the list of running programs.
- Built tools arrive as proposals and skills arrive turned off. Nothing from the set runs until the person turns it on.
- When you export the set again, people import the new revision the same way.
- To pin the file as well, give its SHA-256 next to it, or link it at one commit.

## What Connect checks

| You publish | Pinned by | Connect checks |
| --- | --- | --- |
| Skills on GitHub | commit | each file against its Git object id |
| Skills by index | checksum of the index and of each `SKILL.md` | each `SKILL.md` against its `digest`, same host only |
| Tools on GitHub | commit | text files only; waits for Make live |
| A set | owner key and revision | the signature, and that the revision is not older |
