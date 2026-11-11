import { area } from "./acts";
import type { Area } from "./types";

/* Every act a connection carries, named the way a person would say it out
   loud. The rule on each one is derived from the name when it arrives, so a
   connection is safe the moment it lands and you are free to disagree. */

export const ACTS = {
  Filesystem: [
    area("Files", ["Read a file", "Read file details", "Search by name", "Search inside files",
      "Write a file", "Append to a file", "Move a file", "Copy a file", "Delete a file"]),
    area("Folders", ["List a folder", "Watch a folder for changes",
      "Create a folder", "Move a folder", "Delete a folder"]),
  ],
  Linear: [
    area("Issues", ["Read an issue", "List issues", "Search issues", "Create an issue",
      "Update an issue", "Comment on an issue", "Assign an issue", "Close an issue", "Delete an issue"]),
    area("Projects", ["Read a project", "List projects", "Create a project",
      "Update a project", "Archive a project", "Delete a project"]),
    area("Cycles", ["Read a cycle", "List cycles", "Create a cycle", "Update a cycle"]),
    area("Teams", ["Read a team", "List teams", "List members", "Invite a member"]),
    area("Labels", ["List labels", "Create a label", "Delete a label"]),
  ],
  GitHub: [
    area("Repositories", ["Read a repository", "List repositories", "Search code",
      "Create a repository", "Update a repository", "Delete a repository"]),
    area("Issues", ["Read an issue", "List issues", "Search issues",
      "Create an issue", "Comment on an issue", "Label an issue", "Close an issue"]),
    area("Pull requests", ["Read a pull request", "List pull requests", "Read the changes",
      "Create a pull request", "Comment on a pull request", "Request a review",
      "Approve a pull request", "Merge a pull request"]),
    area("Branches", ["Read a branch", "List branches", "Create a branch",
      "Delete a branch", "Force push to a branch"]),
    area("Workflows", ["List workflow runs", "Read a run log", "Search runs",
      "Start a workflow", "Cancel a run", "Run a workflow again"]),
    area("Releases", ["List releases", "Create a release", "Delete a release"]),
    area("Members", ["List members", "Invite a member", "Remove a member"]),
  ],
  Slack: [
    area("Messages", ["Read messages in a channel", "Search messages",
      "Post a message", "Reply in a thread", "Add a reaction"]),
    area("Channels", ["Read channel details", "List channels", "List members", "Join a channel"]),
  ],
  Notion: [
    area("Pages", ["Read a page", "Search pages", "List child pages",
      "Create a page", "Update a page", "Move a page", "Delete a page"]),
    area("Databases", ["Read a database", "List databases", "Search a database",
      "Create a row", "Update a row", "Update a database", "Delete a row"]),
    area("Blocks", ["Read a block", "List blocks", "Append a block", "Update a block", "Delete a block"]),
    area("People", ["Read a person", "List people", "Read your own details"]),
  ],
  Jira: [
    area("Issues", ["Read an issue", "Search issues", "List issue types", "Create an issue",
      "Update an issue", "Comment on an issue", "Assign an issue", "Move an issue on", "Delete an issue"]),
    area("Projects", ["Read a project", "List projects", "Read the board",
      "Create a project", "Update a project", "Archive a project"]),
    area("Sprints", ["Read a sprint", "List sprints", "Create a sprint", "Start a sprint", "Close a sprint"]),
    area("Attachments", ["List attachments", "Download an attachment",
      "Add an attachment", "Delete an attachment"]),
    area("People", ["Read a person", "List people", "Give someone a role"]),
    area("Webhooks", ["List webhooks", "Create a webhook", "Delete a webhook"]),
  ],
  PostgreSQL: [
    area("Reading", ["List the tables", "Read a table shape", "Read the indexes",
      "Search a table", "Explain a query", "Count rows"]),
  ],
  Gmail: [
    area("Mail", ["Read a message", "List messages", "Search messages",
      "Send a message", "Reply to a message", "Move a message"]),
    area("Labels", ["List labels", "Add a label", "Remove a label"]),
    area("Drafts", ["Read a draft", "List drafts", "Create a draft", "Delete a draft"]),
  ],
  "Google Calendar": [
    area("Events", ["Read an event", "List events", "Search events",
      "Create an event", "Move an event", "Cancel an event"]),
    area("Calendars", ["List calendars", "Read free time"]),
  ],
  "Google Drive": [
    area("Files", ["Read a file", "List files", "Search files", "Download a file",
      "Create a file", "Update a file", "Delete a file"]),
    area("Sharing", ["Read who has access", "Share a file", "Change who has access", "Remove access"]),
  ],
  Sentry: [
    area("Issues", ["Read an issue", "List issues", "Search issues",
      "Assign an issue", "Resolve an issue", "Ignore an issue"]),
    area("Events", ["Read an event", "List events", "Search events", "Read a stack trace"]),
    area("Projects", ["Read a project", "List projects", "Create a project", "Update a project"]),
    area("Releases", ["Read a release", "List releases", "Create a release", "Delete a release"]),
  ],
} satisfies Record<string, Area[]>;
