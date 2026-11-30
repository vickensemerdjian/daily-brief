// Shared, provider-agnostic data model. Provider adapters (Google now, Outlook later)
// convert API responses into these shapes; everything downstream only sees these.
//
// Record ids are "<accountId>|<providerItemId>" so items from different accounts never collide.

/**
 * @typedef {Object} Person
 * @property {string} email        lowercase
 * @property {string} name         display name ("" if unknown)
 */

/**
 * @typedef {Object} Contact      stored in the `people` store
 * @property {string} id           "<accountId>|<email>"
 * @property {string} accountId
 * @property {string} provider
 * @property {string} email
 * @property {string} name
 * @property {string|null} photoUrl
 */

/**
 * @typedef {Object} MailMessage
 * @property {string} id
 * @property {Person} from
 * @property {Person[]} to         To + Cc
 * @property {number} at           epoch ms
 * @property {string} snippet
 * @property {boolean} fromMe
 * @property {boolean} unread
 */

/**
 * @typedef {Object} MailThread
 * @property {string} id           "<accountId>|<threadId>"
 * @property {string} accountId
 * @property {string} provider     "google" | "microsoft"
 * @property {string} threadId
 * @property {string} subject
 * @property {string} snippet      latest message snippet
 * @property {Person} from         sender of the latest message
 * @property {Person[]} participants  everyone except the account owner
 * @property {MailMessage[]} messages  oldest first
 * @property {number} messageCount
 * @property {number} lastMessageAt   epoch ms
 * @property {boolean} unread
 * @property {boolean} inInbox
 * @property {boolean} starred
 * @property {boolean} important
 * @property {boolean} lastFromMe  true => we're waiting on them
 * @property {string} category     "primary" | "promotions" | "social" | "updates" | "forums"
 * @property {string[]} labels     provider label ids (raw)
 * @property {string} webUrl
 */

/**
 * @typedef {Object} Attendee
 * @property {string} email
 * @property {string} name
 * @property {string} response     "accepted" | "declined" | "tentative" | "needsAction"
 * @property {boolean} self
 * @property {boolean} organizer
 * @property {boolean} optional
 */

/**
 * @typedef {Object} CalendarEvent
 * @property {string} id           "<accountId>|<calendarId>|<eventId>"
 * @property {string} accountId
 * @property {string} provider
 * @property {string} calendarId
 * @property {string} calendarName
 * @property {string} eventId
 * @property {string} iCalUID      same meeting across accounts shares this
 * @property {string} title
 * @property {number} startMs
 * @property {number} endMs
 * @property {boolean} allDay
 * @property {string} location
 * @property {string} description  plain-ish text, truncated
 * @property {Attendee[]} attendees
 * @property {Person|null} organizer
 * @property {string} myResponse   "accepted" | "declined" | "tentative" | "needsAction" | "owner"
 * @property {string|null} meetUrl Meet / Zoom / Teams join link
 * @property {string} webUrl
 * @property {string} color
 * @property {string} type         "default" | "outOfOffice" | "focusTime" | "birthday" | ...
 */

/**
 * @typedef {Object} Task
 * @property {string} id           "<accountId>|<taskId>"
 * @property {string} accountId
 * @property {string} provider
 * @property {string} listId
 * @property {string} listTitle
 * @property {string} taskId
 * @property {string} title
 * @property {string} notes
 * @property {number|null} dueMs   date-only in Google (midnight UTC)
 * @property {boolean} completed
 * @property {number|null} completedAt
 * @property {number} updatedAt
 * @property {string|null} parentId
 * @property {string} webUrl
 */

/**
 * @typedef {Object} DocRef
 * @property {string} id           "<accountId>|<fileId>"
 * @property {string} accountId
 * @property {string} provider
 * @property {string} fileId
 * @property {string} title
 * @property {string} mimeType
 * @property {string} kind         "doc" | "sheet" | "slides" | "form" | "pdf" | "image" | "file"
 * @property {string} webUrl
 * @property {string|null} iconUrl
 * @property {number|null} modifiedAt
 * @property {number|null} modifiedByMeAt
 * @property {number|null} viewedByMeAt
 * @property {number|null} sharedWithMeAt
 * @property {Person|null} sharedBy
 * @property {Person|null} lastModifiedBy
 * @property {Person[]} owners
 * @property {boolean} starred
 * @property {string[]} reasons    why it's here: "recent" | "shared"
 */

export const STORES = ["threads", "events", "tasks", "docs", "people"];

export function person(name, email) {
  return { name: (name || "").trim(), email: (email || "").trim().toLowerCase() };
}

export function recordId(accountId, ...parts) {
  return [accountId, ...parts].join("|");
}
