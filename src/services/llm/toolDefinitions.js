/**
 * Tool definitions and execution mapping for ZenBot's Agentic capabilities.
 * Strictly restricted to Lance (owner) to safeguard workspace and system integrity.
 */

const fs = require('fs');
const path = require('path');
const defaultConfig = require('../../config');
const lifecycle = require('../../utils/lifecycle');
const logger = require('../../utils/logger');
const { createTrustContext, UNTRUSTED_SOURCE_TOOLS, TAINT_BLOCKED_TOOLS } = require('../../core/trustContext');

// Tools whose results put local or private data into the model's context
const LOCAL_READ_TOOLS = new Set([
    'read_file',
    'search_files',
    'list_directory',
    'find_files',
    'search_memory'
]);

const HIGH_SECURITY_TOOLS = new Set([
    'read_file',
    'write_file',
    'edit_file',
    'propose_self_upgrade',
    'list_directory',
    'search_files',
    'find_files',
    'send_file_to_owner',
    'run_command',
    'control_bot_lifecycle'
]);

const CLOUD_BLOCKED_TOOLS = new Set([
    'write_file',
    'edit_file',
    'propose_self_upgrade',
    'run_command'
]);

const OWNER_ONLY_TOOLS = new Set([
    'manage_daily_routine',
    'manage_vip_contact',
    'manage_unanswered',
    'add_commitment',
    'manage_commitment'
]);

const VAULT_PROXY_TOOLS = new Set([
    'read_file',
    'list_directory',
    'search_files',
    'find_files',
    'send_file_to_owner'
]);

const toolSpecs = [
    {
        name: 'read_file',
        description: 'Read contents of a text file or extract text directly from a PDF (.pdf) inside the project workspace or whitelisted Personal Vaults (Documents, Downloads, Desktop) with line numbers.',
        parameters: {
            type: 'object',
            properties: {
                filePath: {
                    type: 'string',
                    description: 'Relative workspace path (e.g. "src/bot.js") or vault path (e.g. "Documents/notes.txt", "Downloads/Resume.pdf").'
                },
                maxLines: {
                    type: 'integer',
                    description: 'Maximum lines of content to read (default: 100).'
                },
                offset: {
                    type: 'integer',
                    description: 'Line offset to start reading from (0-indexed).'
                }
            },
            required: ['filePath']
        }
    },
    {
        name: 'write_file',
        description: 'Create a new file or completely overwrite an existing file inside the project workspace. Note: Modifying ZenBot source code files (src/, index.js, etc.) automatically stages a permission request for Lance to approve.',
        parameters: {
            type: 'object',
            properties: {
                filePath: {
                    type: 'string',
                    description: 'Relative path of the file to create or overwrite.'
                },
                content: {
                    type: 'string',
                    description: 'The full text content to write into the file.'
                },
                reason: {
                    type: 'string',
                    description: 'Why this file is being created or modified.'
                }
            },
            required: ['filePath', 'content']
        }
    },
    {
        name: 'edit_file',
        description: 'Perform an exact substring replacement in a file. Note: Modifying ZenBot source code files (src/, index.js, etc.) automatically stages a permission request for Lance to approve before applying.',
        parameters: {
            type: 'object',
            properties: {
                filePath: {
                    type: 'string',
                    description: 'Relative path of the file to modify.'
                },
                targetContent: {
                    type: 'string',
                    description: 'The exact existing block of code/text to replace (must match exactly including whitespace).'
                },
                replacementContent: {
                    type: 'string',
                    description: 'The new block of code/text to insert.'
                },
                reason: {
                    type: 'string',
                    description: 'Brief explanation of why this code edit is needed.'
                }
            },
            required: ['filePath', 'targetContent', 'replacementContent']
        }
    },
    {
        name: 'propose_self_upgrade',
        description: 'Propose a code fix or new capability upgrade to ZenBot\'s own codebase when you encounter a bug, limitation, or missing feature. When adding a new tool, include the tool spec, TOOL_CATEGORIES entry, trigger keywords, and executeTool handler cleanly together. Stages the change and asks Lance to tap the approve button or send "approve <proposal id>" before modifying disk.',
        parameters: {
            type: 'object',
            properties: {
                filePath: {
                    type: 'string',
                    description: 'Relative path of the source file to fix or upgrade (e.g. "src/services/automationService.js").'
                },
                operation: {
                    type: 'string',
                    description: '"edit" for replacing a block of code in an existing file, or "write" for creating a new file.'
                },
                reason: {
                    type: 'string',
                    description: 'Clear explanation for Lance of what problem this fixes or what new capability it adds.'
                },
                targetContent: {
                    type: 'string',
                    description: 'Required if operation="edit": the exact existing code block to replace (read the file first with read_file).'
                },
                replacementContent: {
                    type: 'string',
                    description: 'Required if operation="edit": the new replacement code block.'
                },
                content: {
                    type: 'string',
                    description: 'Required if operation="write": full content of the new file.'
                }
            },
            required: ['filePath', 'operation', 'reason']
        }
    },
    {
        name: 'read_discord_channel',
        description: 'Read recent messages from any connected Discord server or channel (e.g. "BANORANTTT", "col", "rodericks", "#general", or a server/channel ID). Use this to check server activity or watch for new messages.',
        parameters: {
            type: 'object',
            properties: {
                target: {
                    type: 'string',
                    description: 'Server name (e.g. "banorant"), channel name (e.g. "general"), or Discord server/channel ID (e.g. "1484106877708013608").'
                },
                limit: {
                    type: 'integer',
                    description: 'Number of recent messages to fetch (default: 20, max: 50).'
                }
            },
            required: ['target']
        }
    },
    {
        name: 'delete_discord_message',
        description: 'Delete one or more messages from a Discord channel or current DM. Supports deleting "your last message" via messageId="last_bot" (default) or by exact Snowflake ID. STRICT RULE: Only delete messages when Lance explicitly instructs you to do so.',
        parameters: {
            type: 'object',
            properties: {
                target: {
                    type: 'string',
                    description: 'Target channel/server name, ID, "here", "current", or "dm". Omit to use the current DM or channel.'
                },
                messageId: {
                    type: 'string',
                    description: 'Message Snowflake ID, "last" / "last_bot" (most recent message sent by ZenBot, default), or "last_any" / "last_user".'
                },
                count: {
                    type: 'integer',
                    description: 'Number of recent bot messages to delete when using "last" / "last_bot" (default: 1, max: 10).'
                }
            }
        }
    },
    {
        name: 'edit_discord_message',
        description: 'Edit one of ZenBot\'s existing messages in the current DM or a Discord server channel when Lance instructs you.',
        parameters: {
            type: 'object',
            properties: {
                newContent: {
                    type: 'string',
                    description: 'The updated message text.'
                },
                target: {
                    type: 'string',
                    description: 'Target channel/server name, ID, "here", or "dm". Omit to use the current DM or channel.'
                },
                messageId: {
                    type: 'string',
                    description: 'Message Snowflake ID, or "last" / "last_bot" (most recent message sent by ZenBot, default).'
                }
            },
            required: ['newContent']
        }
    },
    {
        name: 'react_discord_message',
        description: 'Add an emoji reaction to a message in the current DM or a Discord server channel when Lance instructs you.',
        parameters: {
            type: 'object',
            properties: {
                emoji: {
                    type: 'string',
                    description: 'Unicode emoji (e.g. "👍", "🔥", "❤️") or custom emoji string.'
                },
                target: {
                    type: 'string',
                    description: 'Target channel/server name, ID, "here", or "dm". Omit to use the current DM or channel.'
                },
                messageId: {
                    type: 'string',
                    description: 'Message Snowflake ID, "last_any" / "last_user" (most recent user message, default), or "last_bot".'
                }
            },
            required: ['emoji']
        }
    },
    {
        name: 'post_discord_message',
        description: 'Send/post a message to a specific channel in a connected Discord server (e.g. "BANORANTTT", "col", "rodericks", "#general", or a channel/server ID). STRICT RULE: ONLY call this tool when Lance explicitly commands you to post or send a message to another channel/server. NEVER call this tool during normal conversation or banter.',
        parameters: {
            type: 'object',
            properties: {
                target: {
                    type: 'string',
                    description: 'Target server or channel name (e.g. "banorant #general", "BANORANTTT", "col", "#general") or channel/server ID.'
                },
                message: {
                    type: 'string',
                    description: 'The exact text message to post to the Discord channel.'
                }
            },
            required: ['target', 'message']
        }
    },
    {
        name: 'set_owner_availability',
        description: 'Check or update Lance\'s availability/AFK status (use "status" to read current status without changing it; use "online", "away", "sleep", or "auto" to update/override).',
        parameters: {
            type: 'object',
            properties: {
                state: {
                    type: 'string',
                    description: 'Target action/state: "status" (read-only check of current availability), "online" (active, suppress AFK replies), "away" (AFK/busy), "sleep" (asleep), or "auto" (automatic detection).'
                },
                reason: {
                    type: 'string',
                    description: 'Optional reason or duration (e.g. "in class for 2h", "active now").'
                }
            },
            required: ['state']
        }
    },
    {
        name: 'control_bot_lifecycle',
        description: 'Put ZenBot into Standby Mode or Maintenance Mode (DND "Under Maintenance" notice), Wake ZenBot back up, Restart, or Shut Down the ZenBot Node process cleanly (Owner DM only).',
        parameters: {
            type: 'object',
            properties: {
                action: {
                    type: 'string',
                    description: 'Lifecycle action: "standby" (pause background tasks & server replies), "maintenance" (DND status + maintenance notice on mentions/DMs), "maintenance_off" / "wake" (resume online), "restart", "shutdown" (exit Node process), or "shutdown_maintenance" (exit main bot and launch standalone maintenance responder).'
                },
                reason: {
                    type: 'string',
                    description: 'Optional reason for standby/maintenance/shutdown.'
                }
            },
            required: ['action']
        }
    },
    {
        name: 'list_directory',
        description: 'List files and directories inside the project workspace or Personal Vaults ("Documents", "Downloads", "Desktop").',
        parameters: {
            type: 'object',
            properties: {
                dirPath: {
                    type: 'string',
                    description: 'Directory path to inspect (e.g. ".", "src", "Downloads", "Documents", "Desktop").'
                },
                depth: {
                    type: 'integer',
                    description: 'Recursion depth (default: 1).'
                }
            }
        }
    },
    {
        name: 'search_files',
        description: 'Search for a text string or keyword inside text files in the project workspace or Personal Vaults ("Documents", "Downloads", "Desktop").',
        parameters: {
            type: 'object',
            properties: {
                query: {
                    type: 'string',
                    description: 'The text or identifier to search for.'
                },
                dirPath: {
                    type: 'string',
                    description: 'Directory to start searching from (default: ".", or "Documents", "Downloads", "Desktop").'
                }
            },
            required: ['query']
        }
    },
    {
        name: 'find_files',
        description: 'Find files by filename, extension, category ("image", "video", "audio", "document"), or wildcard ("random", "*", "all") across Lance\'s Personal Vaults (Documents, Downloads, Desktop) and the project workspace. Annotates files with sendableToDiscord (<= 25 MB).',
        parameters: {
            type: 'object',
            properties: {
                query: {
                    type: 'string',
                    description: 'Filename keywords, extension, category ("image", "video", "document"), or "random" / "*" for any file.'
                },
                location: {
                    type: 'string',
                    description: 'Where to search: "all" (default), "vault", "workspace", "Downloads", "Documents", or "Desktop".'
                }
            },
            required: ['query']
        }
    },
    {
        name: 'send_file_to_owner',
        description: 'Send/upload a file from Lance\'s PC (workspace or Personal Vault: Documents, Downloads, Desktop) directly to Lance in Discord DM (up to 25 MB). Sensitive files (.env, private keys, browser credentials) are blocked.',
        parameters: {
            type: 'object',
            properties: {
                filePath: {
                    type: 'string',
                    description: 'Path returned by find_files/list_directory (e.g. "Downloads/reviewer.pdf", "Documents/notes.txt").'
                },
                caption: {
                    type: 'string',
                    description: 'Optional short message to accompany the file attachment.'
                }
            },
            required: ['filePath']
        }
    },
    {
        name: 'remember_fact',
        description: 'Save a persistent personal fact, schedule, deadline, reminder note, or key context about Lance to long-term memory (facts.json). Use proactively when Lance shares important information.',
        parameters: {
            type: 'object',
            properties: {
                fact: {
                    type: 'string',
                    description: 'Concise, clear statement of the fact to remember.'
                },
                category: {
                    type: 'string',
                    description: 'Optional category: "Preference", "Routine/Health", "Work/Tech", "Goal", "Schedule", or "General".'
                }
            },
            required: ['fact']
        }
    },
    {
        name: 'save_preference',
        description: 'Save a recurring workflow rule, style preference, or behavioral instruction from Lance (preferences.json) so ZenBot always follows it.',
        parameters: {
            type: 'object',
            properties: {
                rule: {
                    type: 'string',
                    description: 'Clear actionable rule or preference statement.'
                },
                category: {
                    type: 'string',
                    description: 'Category such as "workflow", "coding_style", "communication", or "preference".'
                }
            },
            required: ['rule']
        }
    },
    {
        name: 'search_memory',
        description: 'Search across Lance\'s stored facts, learned preferences, tracked projects, and past conversation memories.',
        parameters: {
            type: 'object',
            properties: {
                query: {
                    type: 'string',
                    description: 'Topic, project name, or keyword to look up in memory.'
                }
            },
            required: ['query']
        }
    },
    {
        name: 'set_persona_mode',
        description: 'Switch ZenBot\'s live communication mode and humor level (e.g. when Lance asks for formal mode only, serious mode, or playful banter) and persist the preference.',
        parameters: {
            type: 'object',
            properties: {
                mode: {
                    type: 'string',
                    description: 'Target mode: "formal" (level 0, serious professional agent), "casual" (level 1-2), or "humorous" (level 3+).'
                },
                humorLevel: {
                    type: 'integer',
                    description: 'Explicit humor intensity 0 (formal/serious) to 5 (peak shitpost).'
                },
                rule: {
                    type: 'string',
                    description: 'Optional communication rule to persist in preferences.'
                }
            }
        }
    },
    {
        name: 'update_project_task',
        description: 'Add a new task or mark a task completed on one of Lance\'s tracked projects.',
        parameters: {
            type: 'object',
            properties: {
                project: {
                    type: 'string',
                    description: 'Project ID or name (e.g. "zenbot", "balik-belongings", "personal-portfolio").'
                },
                task: {
                    type: 'string',
                    description: 'The task text (for add) or substring/1-based index (for complete).'
                },
                action: {
                    type: 'string',
                    description: '"add" (default) or "complete".'
                }
            },
            required: ['project', 'task']
        }
    },
    {
        name: 'web_search',
        description: 'Search the live web for current real-time information, documentation, news, or technical questions using DuckDuckGo.',
        parameters: {
            type: 'object',
            properties: {
                query: {
                    type: 'string',
                    description: 'The search query or research topic.'
                },
                maxResults: {
                    type: 'integer',
                    description: 'Maximum search results to return (default: 5).'
                }
            },
            required: ['query']
        }
    },
    {
        name: 'fetch_web_page',
        description: 'Fetch and read the full text/markdown content of a web page by its URL. Useful for reading documentation, articles, or GitHub pages.',
        parameters: {
            type: 'object',
            properties: {
                url: {
                    type: 'string',
                    description: 'The full HTTP/HTTPS URL of the web page to read.'
                },
                maxChars: {
                    type: 'integer',
                    description: 'Maximum characters of text to extract (default: 4000).'
                }
            },
            required: ['url']
        }
    },
    {
        name: 'run_command',
        description: 'Execute a shell terminal command in the project directory (e.g. "git status", "git diff", "node -v", "npm test"). Restricted to safe workspace operations.',
        parameters: {
            type: 'object',
            properties: {
                command: {
                    type: 'string',
                    description: 'The terminal command line to run.'
                }
            },
            required: ['command']
        }
    },
    {
        name: 'set_reminder',
        description: 'Schedule a future task reminder or repeating alarm for Lance (e.g. "in 30 mins", "in 2 hours", "tomorrow at 9am", "at 8:30pm", "every weekday at 8am", "every day at 7pm"). Sends a Discord alert when due.',
        parameters: {
            type: 'object',
            properties: {
                task: {
                    type: 'string',
                    description: 'The task description or reminder text.'
                },
                timeString: {
                    type: 'string',
                    description: 'When to remind Lance, e.g. "in 30 mins", "in 2h", "tomorrow at 8am", "at 5:30pm", "every weekday at 8am", or "every day at 7pm".'
                }
            },
            required: ['task', 'timeString']
        }
    },
    {
        name: 'list_reminders',
        description: 'List all currently active, scheduled reminders and tasks for Lance.',
        parameters: {
            type: 'object',
            properties: {}
        }
    },
    {
        name: 'delete_reminder',
        description: 'Delete or cancel an upcoming reminder by ID or index number.',
        parameters: {
            type: 'object',
            properties: {
                id: {
                    type: 'string',
                    description: 'The reminder ID (e.g. "rem_123...") or numeric index.'
                }
            },
            required: ['id']
        }
    },
    {
        name: 'schedule_automation',
        description: 'Schedule a recurring autonomous Hermes Agent watcher or background task (e.g. "daily at 8am send my standup", "every 2 hours check https://example.com for price drops", "every 6 hours check git status"). Runs independently even when Lance is away.',
        parameters: {
            type: 'object',
            properties: {
                name: {
                    type: 'string',
                    description: 'Brief 2-5 word name describing the watcher or automation.'
                },
                scheduleStr: {
                    type: 'string',
                    description: 'When/how often to run: "every 30m", "every 1 hour", "every 2 hours", "daily at 8am", etc.'
                },
                prompt: {
                    type: 'string',
                    description: 'The task instructions or condition to monitor.'
                },
                url: {
                    type: 'string',
                    description: 'Optional URL to monitor for web watcher tasks.'
                }
            },
            required: ['name', 'scheduleStr', 'prompt']
        }
    },
    {
        name: 'list_automations',
        description: 'List all currently active scheduled autonomous watchers and background tasks.',
        parameters: {
            type: 'object',
            properties: {}
        }
    },
    {
        name: 'delete_automation',
        description: 'Cancel or delete an active automation by its ID or index number.',
        parameters: {
            type: 'object',
            properties: {
                id: {
                    type: 'string',
                    description: 'The automation ID (e.g. "auto_123...") or numeric index.'
                }
            },
            required: ['id']
        }
    },
    {
        name: 'manage_daily_routine',
        description: 'List, complete, snooze, add, toggle, or delete Lance\'s daily routines (OJT Tracker, Genshin, MCOC, Silver Palace) with streaks and PHT reset times.',
        parameters: {
            type: 'object',
            properties: {
                action: {
                    type: 'string',
                    description: 'Action: "list" | "complete" | "snooze" | "add" | "toggle" | "delete".'
                },
                id: {
                    type: 'string',
                    description: 'Routine ID (e.g. "ojt_daily", "genshin_daily") for complete/snooze/toggle/delete.'
                },
                name: {
                    type: 'string',
                    description: 'Routine display name (required for add).'
                },
                category: {
                    type: 'string',
                    description: 'Routine category such as "ojt", "game", or "general" (for add).'
                },
                resetHour: {
                    type: 'integer',
                    description: 'Daily reset hour 0-23 in Asia/Manila (for add, default 4).'
                },
                resetMinute: {
                    type: 'integer',
                    description: 'Daily reset minute 0-59 (for add, default 0).'
                },
                daysOfWeek: {
                    type: 'string',
                    description: 'Comma-separated weekdays 0-6 (0=Sun), e.g. "1,2,3,4,5", or "*" for daily (for add).'
                },
                snoozeHours: {
                    type: 'number',
                    description: 'Hours to snooze (for snooze, default 2).'
                }
            },
            required: ['action']
        }
    },
    {
        name: 'manage_vip_contact',
        description: 'List, add, or remove VIP contacts (Discord users or Messenger/external names) who trigger unanswered-message nudges.',
        parameters: {
            type: 'object',
            properties: {
                action: {
                    type: 'string',
                    description: 'Action: "list" | "add" | "remove".'
                },
                id: {
                    type: 'string',
                    description: 'VIP contact ID (for remove).'
                },
                name: {
                    type: 'string',
                    description: 'VIP contact display name (required for add).'
                },
                source: {
                    type: 'string',
                    description: 'Source platform: "discord" (default) or "messenger".'
                },
                discordUserId: {
                    type: 'string',
                    description: 'Discord user ID for discord VIP contacts.'
                },
                channelId: {
                    type: 'string',
                    description: 'Optional watched Discord channel ID for this VIP.'
                },
                nudgeDelayMins: {
                    type: 'integer',
                    description: 'Minutes to wait before nudging (default 45).'
                }
            },
            required: ['action']
        }
    },
    {
        name: 'manage_unanswered',
        description: 'List pending unanswered VIP messages or mark one replied, snoozed, or dismissed.',
        parameters: {
            type: 'object',
            properties: {
                action: {
                    type: 'string',
                    description: 'Action: "list" | "mark_replied" | "snooze" | "dismiss".'
                },
                id: {
                    type: 'string',
                    description: 'Unanswered message ID (for mark_replied/snooze/dismiss).'
                },
                snoozeHours: {
                    type: 'number',
                    description: 'Hours to snooze (for snooze, default 1).'
                }
            },
            required: ['action']
        }
    },
    {
        name: 'add_commitment',
        description: 'Record a promise or commitment Lance made, optionally with a due date/time.',
        parameters: {
            type: 'object',
            properties: {
                what: {
                    type: 'string',
                    description: 'The commitment or promise to track.'
                },
                due: {
                    type: 'string',
                    description: 'Optional due date/time (ISO date string, Unix ms, or natural date like "tomorrow at 5pm").'
                }
            },
            required: ['what']
        }
    },
    {
        name: 'manage_commitment',
        description: 'List, mark done, snooze, or cancel Lance\'s open commitments/promises. Use query with a commitment ID or words from its text.',
        parameters: {
            type: 'object',
            properties: {
                action: {
                    type: 'string',
                    description: 'Action: "list" | "done" | "snooze" | "cancel".'
                },
                query: {
                    type: 'string',
                    description: 'Commitment ID or words from the commitment text (for done/snooze/cancel).'
                },
                snoozeHours: {
                    type: 'number',
                    description: 'Hours to snooze (for snooze, default 1).'
                }
            },
            required: ['action']
        }
    },
    {
        name: 'get_daily_brief',
        description: 'Get the deterministic zero-LLM Daily JARVIS brief: unanswered VIPs, pending dailies/routines, commitments/reminders, and Pasig weather.',
        parameters: {
            type: 'object',
            properties: {}
        }
    },
    {
        name: 'unlock_tools',
        description: 'Unlock additional tool categories ONLY when a tool you need is missing from your active list (never call this if you already have the needed tool). Categories: "files", "code_edit", "discord", "memory", "web", "scheduling", "daily", or "all".',
        parameters: {
            type: 'object',
            properties: {
                categories: {
                    type: 'string',
                    description: 'Comma-separated categories to unlock: "files", "code_edit", "discord", "memory", "web", "scheduling", "daily", or "all".'
                }
            },
            required: ['categories']
        }
    }
];

const TOOL_CATEGORIES = {
    files: ['read_file', 'list_directory', 'search_files', 'find_files', 'send_file_to_owner'],
    code_edit: ['read_file', 'write_file', 'edit_file', 'propose_self_upgrade', 'run_command', 'search_files', 'list_directory'],
    discord: ['read_discord_channel', 'post_discord_message', 'delete_discord_message', 'edit_discord_message', 'react_discord_message', 'set_owner_availability'],
    lifecycle: ['control_bot_lifecycle'],
    memory: ['remember_fact', 'save_preference', 'search_memory', 'set_persona_mode', 'update_project_task'],
    web: ['web_search', 'fetch_web_page'],
    scheduling: ['set_reminder', 'list_reminders', 'delete_reminder', 'schedule_automation', 'list_automations', 'delete_automation'],
    daily: ['manage_daily_routine', 'manage_vip_contact', 'manage_unanswered', 'add_commitment', 'manage_commitment', 'get_daily_brief']
};

// Greetings, mic checks and "stop": a message made only of these words asks for no action.
// Confirmations ("yes", "sure", "do it") are deliberately absent, since they can approve one.
const SMALL_TALK_CORE = new Set(['hello', 'hi', 'hey', 'yo', 'sup', 'test', 'testing', 'ping', 'stop', 'thanks', 'thank', 'ty', 'lol', 'lmao', 'haha', 'hehe']);
const SMALL_TALK_FILLER = new Set(['im', 'i', 'am', 'just', 'only', 'a', 'this', 'is', 'how', 'are', 'you', 'u', 'there', 'again', 'world', 'bot', 'zen', 'zenbot', 'bro', 'po', 'lang']);

function isSmallTalk(text = '') {
    const words = String(text)
        .toLowerCase()
        .replace(/<@[!&]?\d+>/g, ' ')
        .replace(/['’]/g, '')
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean);
    // "test again", "test this" and "stop 3" point at something, so they are requests; "test 123" is a mic check
    if (/\b(?:test|stop|ping) (?:this|again)\b/.test(words.join(' '))) return false;
    const digits = words.filter(w => /^\d+$/.test(w));
    if (digits.length > 0 && !/^123\d*$/.test(digits.join(''))) return false;
    return words.some(w => SMALL_TALK_CORE.has(w)) &&
        words.every(w => SMALL_TALK_CORE.has(w) || SMALL_TALK_FILLER.has(w) || digits.includes(w));
}

// Never offered on a guess: the agent has to ask for these through unlock_tools
const FALLBACK_WITHHELD_TOOLS = [
    'post_discord_message',
    'delete_discord_message',
    'edit_discord_message',
    'react_discord_message',
    'set_owner_availability',
    'set_persona_mode',
    'update_project_task'
];

/** Llama models often send numbers and booleans as strings; restore the schema's types. */
function coerceArgs(name, args) {
    const properties = toolSpecs.find(s => s.name === name)?.parameters?.properties;
    if (!properties) return args;
    const out = { ...args };
    for (const [key, value] of Object.entries(out)) {
        const type = properties[key]?.type;
        if (typeof value !== 'string') continue;
        if ((type === 'integer' || type === 'number') && value.trim() && Number.isFinite(Number(value))) {
            out[key] = Number(value);
        } else if (type === 'boolean' && /^(?:true|false)$/i.test(value)) {
            out[key] = value.toLowerCase() === 'true';
        }
    }
    return out;
}

function _filterSpecs(allowedNames = null) {
    if (!allowedNames) return toolSpecs;
    const allowedSet = allowedNames instanceof Set ? allowedNames : new Set(allowedNames);
    return toolSpecs.filter(spec => allowedSet.has(spec.name));
}

/**
 * Infers the minimal relevant subset of tools for a given user query / task prompt.
 * Always keeps core proactive memory tools + `unlock_tools` so the agent can expand if needed.
 * Enforces VAULT_REQUIRE_DM_ONLY by withholding file/shell tools in non-DM channels.
 */
function inferToolNamesForQuery(query = '', optionsOrExtras = []) {
    const text = String(query || '').toLowerCase();
    const isArrayExtras = Array.isArray(optionsOrExtras) || typeof optionsOrExtras === 'string';
    const opts = isArrayExtras ? { extraCategories: optionsOrExtras } : (optionsOrExtras || {});
    const extraCategories = opts.extraCategories || [];
    const isDM = opts.isDM !== undefined ? Boolean(opts.isDM) : true;
    const isOwner = opts.isOwner !== undefined ? Boolean(opts.isOwner) : true;
    const isCloud = opts.isCloud !== undefined ? Boolean(opts.isCloud) : Boolean(defaultConfig.deployment?.isCloud);
    const dmLockActive = Boolean(defaultConfig.security?.requireDmOnly && !isDM);

    const names = new Set(['remember_fact', 'save_preference', 'unlock_tools']);
    const extras = Array.isArray(extraCategories) ? extraCategories : [extraCategories];

    const addCategory = (cat) => {
        if ((cat === 'files' || cat === 'code_edit') && (dmLockActive || !isOwner)) {
            return;
        }
        const list = TOOL_CATEGORIES[cat];
        if (list) {
            list.forEach(n => {
                if (isCloud && CLOUD_BLOCKED_TOOLS.has(n)) return;
                names.add(n);
            });
        }
    };

    if (extras.includes('all')) {
        for (const s of toolSpecs) {
            if ((dmLockActive || !isOwner) && HIGH_SECURITY_TOOLS.has(s.name)) continue;
            if (isCloud && CLOUD_BLOCKED_TOOLS.has(s.name)) continue;
            names.add(s.name);
        }
        return Array.from(names);
    }

    for (const cat of extras) {
        addCategory(cat);
    }

    let matchedAny = false;

    if (/\b(?:file|files|folder|dir|directory|downloads?|documents?|desktop|pdf|resume|cv|reviewer|notes?|txt|md|read|find|search|send|image|images|photo|photos|picture|pictures|screenshot|screenshots|png|jpg|jpeg|webp|gif|video|mp4|audio|mp3|doc|docx|xls|ppt|zip|random|anything|show|list|open|get|pull|upload|attach|extract|contain|inside)\b/i.test(text)) {
        addCategory('files');
        matchedAny = true;
    }

    if (/\b(?:code|src|source|bug|fix|patch|edit|write|create\s+file|upgrade|propose|self[- ]?upgrade|run|command|cmd|terminal|shell|git|npm|node|test|script|package\.json|handler|service)\b/i.test(text)) {
        addCategory('code_edit');
        matchedAny = true;
    }

    if (/\b(?:discord|server|channel|banorant|banoranttt|rodericks|col|chat|messages?|recap|catch\s*up|summariz|post|reply|delete|unsend|remove|edit|react|reaction|emoji|friends?|status|avail|availability|online|offline|away|afk|sleep|mute|button|buttons|ui)\b/i.test(text)) {
        addCategory('discord');
        matchedAny = true;
    }

    if (/\b(?:shutdown|shut\s*down|turn\s*off|standby|stand\s*by|maintenance|maint|power\s*off|restart|reboot|wake\s+up|wake\s+bot|resume\s+bot|pause\s+bot)\b/i.test(text)) {
        addCategory('lifecycle');
        matchedAny = true;
    }

    if (/\b(?:remember|fact|memory|memories|forget|preference|prefer|rule|persona|formal|serious|casual|humor|mode|project|projects|task|tasks|balik|ti-to)\b/i.test(text)) {
        addCategory('memory');
        matchedAny = true;
    }

    if (/\b(?:web|google|internet|online|search|lookup|look\s*up|http|https|url|site|page|fetch|weather|rain|wttr|news|latest|price|docs?)\b/i.test(text)) {
        addCategory('web');
        matchedAny = true;
    }

    if (/\b(?:remind|reminder|alarm|schedule|automate|automation|cron|watch|watcher|watchers|monitor|pasigrainwatcher|every\s+\d+|daily\s+at|tomorrow|tonight|later)\b|\b(?:recent|latest)\s+(?:[\w-]+\s+){0,3}(?:report|update|alerts?|check)\b/i.test(text)) {
        addCategory('scheduling');
        matchedAny = true;
    }

    if (/\b(?:ojt|ojtracker|mcoc|genshin|silver\s*palace|dail(?:y|ies)|routines?|brief|vip|messenger|unanswered|replied|commitments?)\b/i.test(text)) {
        addCategory('daily');
        matchedAny = true;
    }

    // Fallback for short/ambiguous follow-ups (e.g. "show it", "what happened", "check again")
    // Unknown intent gets read access only; see FALLBACK_WITHHELD_TOOLS.
    if (!matchedAny) {
        const requested = new Set(names);
        addCategory('files');
        addCategory('discord');
        addCategory('memory');
        addCategory('web');
        for (const name of FALLBACK_WITHHELD_TOOLS) {
            if (!requested.has(name)) names.delete(name);
        }
    }

    return Array.from(names);
}

/**
 * Returns formatted Groq + Gemini tool arrays scoped to the inferred intent.
 */
function getToolsForQuery(query = '', optionsOrExtras = []) {
    const toolNames = inferToolNamesForQuery(query, optionsOrExtras);
    return {
        toolNames,
        groqTools: getGroqTools(toolNames),
        geminiTools: getGeminiTools(toolNames)
    };
}

/**
 * Returns tools formatted for OpenAI / Groq standard API.
 */
function getGroqTools(allowedNames = null) {
    return _filterSpecs(allowedNames).map(spec => ({
        type: 'function',
        function: {
            name: spec.name,
            description: spec.description,
            parameters: spec.parameters
        }
    }));
}

/**
 * Returns tools formatted for Google Gemini API schema.
 */
function getGeminiTools(allowedNames = null) {
    // Map standard JSON schema type to Gemini uppercase type
    function convertSchema(paramObj) {
        if (!paramObj) return { type: 'OBJECT', properties: {} };
        const copy = JSON.parse(JSON.stringify(paramObj));
        function fixTypes(node) {
            if (node.type) {
                node.type = node.type.toUpperCase();
            }
            if (node.properties) {
                for (const key of Object.keys(node.properties)) {
                    fixTypes(node.properties[key]);
                }
            }
        }
        fixTypes(copy);
        return copy;
    }

    return [{
        functionDeclarations: _filterSpecs(allowedNames).map(spec => ({
            name: spec.name,
            description: spec.description,
            parameters: convertSchema(spec.parameters)
        }))
    }];
}

/**
 * Executes a tool by name with arguments against the corresponding service.
 */
async function executeTool(name, rawArgs, { config, workspaceService, reminderService, webSearchService, automationService, selfUpgradeService, channelHistory, ownerAvailability, memoryManager, botProfileService, pcBridgeServer, dailyStore, unansweredService, dailyBriefService, sentFilesInTurn, client, automationState, channelCheckStats, userId, username, channelId, isDM = false, skipExit = false, trustContext }) {
    let args = rawArgs;
    if (typeof args === 'string') {
        try {
            args = JSON.parse(args);
        } catch (e) {
            return { error: `Failed to parse tool arguments: ${e.message}` };
        }
    }
    args = coerceArgs(name, args || {});

    if (trustContext) {
        const check = trustContext.canUseTool(name);
        if (!check.allowed) {
            logger.warn(`[SECURITY BLOCK] Trust policy denied ${name}: ${check.reason}`);
            return { error: 'Security Policy Block: ' + check.reason };
        }
    }

    const secConfig = (config && config.security) ? config : defaultConfig;
    const isCloud = Boolean(secConfig.deployment?.isCloud);
    let resolvedUsername = username;

    // Multi-factor High-Security Vault Lock on all file, vault, code, upload, and command tools
    if (HIGH_SECURITY_TOOLS.has(name)) {
        if (!resolvedUsername && client?.users && userId) {
            try {
                const fetched = client.users.cache?.get(userId) || await client.users.fetch(userId);
                resolvedUsername = fetched?.username || '';
            } catch (e) {}
        }

        const access = secConfig.security.verifyFileAccess({
            userId,
            username: resolvedUsername,
            isDM
        });
        if (!access.allowed) {
            logger.warn(`[SECURITY BLOCK] Denied ${name} for userId=${userId || 'unknown'} username=${resolvedUsername || 'unknown'} isDM=${isDM}: ${access.reason}`);
            return { error: `🔒 High-Security Vault Lock: ${access.reason}` };
        }
    }

    // Cloud Security Policy: disable host shell commands & code mutations on shared/cloud hosts
    if (isCloud && CLOUD_BLOCKED_TOOLS.has(name)) {
        return { error: `🔒 Cloud Security Policy: "${name}" is disabled in DEPLOYMENT_MODE=cloud.` };
    }

    const runViaBridgeIfCloud = async (op, opArgs) => {
        if (!isCloud) return null;
        if (!pcBridgeServer || !pcBridgeServer.isConnected()) {
            return {
                __bridgeError: true,
                error: '💻 Your laptop PC Companion is currently offline. ZenBot is running 24/7 in Cloud Mode; once your laptop turns on, Personal Vault files will reconnect automatically.'
            };
        }
        return await pcBridgeServer.callRemote(op, opArgs, {
            userId,
            username: resolvedUsername,
            isDM
        });
    };

    const resolveDiscordTargetChannel = async (rawTarget) => {
        const cleanTarget = String(rawTarget || '').trim();
        const useCurrent = !cleanTarget || /^(?:here|current|this|dm|dms|self)$/i.test(cleanTarget);

        if (useCurrent && channelId && client?.channels) {
            let ch = client.channels.cache?.get?.(channelId) || null;
            if (!ch && typeof client.channels.fetch === 'function') {
                try { ch = await client.channels.fetch(channelId); } catch (e) {}
            }
            if (ch) return ch;
        }

        if (cleanTarget && /^\d{16,22}$/.test(cleanTarget) && client?.channels) {
            let ch = client.channels.cache?.get?.(cleanTarget) || null;
            if (!ch && typeof client.channels.fetch === 'function') {
                try { ch = await client.channels.fetch(cleanTarget); } catch (e) {}
            }
            if (ch) return ch;
        }

        if (channelHistory && typeof channelHistory.resolveTargetChannel === 'function') {
            let fallbackCh = null;
            if (channelId && client?.channels?.cache?.get) {
                fallbackCh = client.channels.cache.get(channelId) || null;
            }
            return channelHistory.resolveTargetChannel(cleanTarget, fallbackCh);
        }

        return null;
    };

    const resolveTargetMessages = async (targetCh, rawMessageId, { defaultMode = 'last_bot', count = 1 } = {}) => {
        const spec = String(rawMessageId || defaultMode).trim();
        const lower = spec.toLowerCase();

        if (/^\d{16,22}$/.test(spec)) {
            const msg = await targetCh.messages.fetch(spec);
            return msg ? [msg] : [];
        }

        const fetched = await targetCh.messages.fetch({ limit: 30 });
        const rawList = Array.isArray(fetched) ? fetched : Array.from(fetched.values());
        const ordered = rawList.sort((a, b) => (b.createdTimestamp || 0) - (a.createdTimestamp || 0));
        const botId = client?.user?.id;
        const limitCount = Math.max(1, Math.min(10, parseInt(count, 10) || 1));

        let matches = ordered;
        if (lower === 'last' || lower === 'last_bot' || lower === 'latest' || lower === 'bot') {
            matches = botId ? ordered.filter(m => m.author?.id === botId) : ordered.filter(m => m.author?.bot);
        } else if (lower === 'last_user' || lower === 'user') {
            matches = ordered.filter(m => m.author?.id !== botId && !m.author?.bot);
        }

        return matches.slice(0, limitCount);
    };

    const ensureOwnerModerationAuth = () => {
        if (secConfig.security?.isAuthorizedOwner) {
            const ok = secConfig.security.isAuthorizedOwner({ userId, username: resolvedUsername });
            if (!ok) {
                return { error: `🔒 Owner authorization required to execute "${name}".` };
            }
        }
        return null;
    };

    if (OWNER_ONLY_TOOLS.has(name)) {
        const authErr = ensureOwnerModerationAuth();
        if (authErr) return authErr;
    }

    try {
        switch (name) {
            case 'web_search': {
                if (!webSearchService) return { error: 'WebSearchService is not available.' };
                return await webSearchService.search(args.query, args.maxResults);
            }

            case 'fetch_web_page': {
                if (!webSearchService) return { error: 'WebSearchService is not available.' };
                return await webSearchService.fetchPage(args.url, args.maxChars);
            }

            case 'read_file': {
                if (isCloud) {
                    const remote = await runViaBridgeIfCloud('read_file', { filePath: args.filePath, maxLines: args.maxLines, offset: args.offset });
                    return remote?.__bridgeError ? { error: remote.error } : remote;
                }
                if (!workspaceService) return { error: 'WorkspaceService is not available.' };
                return await workspaceService.readFile(args.filePath, args.maxLines, args.offset);
            }

            case 'write_file': {
                if (!workspaceService) return { error: 'WorkspaceService is not available.' };
                if (selfUpgradeService && selfUpgradeService.requiresPermission(args.filePath)) {
                    const proposal = selfUpgradeService.stageProposal({
                        filePath: args.filePath,
                        operation: 'write',
                        content: args.content,
                        reason: args.reason || `Write to protected source file ${args.filePath}`,
                        userId,
                        channelId
                    });
                    return {
                        status: 'pending_owner_approval',
                        proposalId: proposal.id,
                        filePath: proposal.filePath,
                        message: `Staged self-upgrade proposal [${proposal.id}] for "${proposal.filePath}". Explain the change to Lance and ask him to tap the Approve button or send "approve ${proposal.id}" in DM to apply it.`
                    };
                }
                return await workspaceService.writeFile(args.filePath, args.content);
            }

            case 'edit_file': {
                if (!workspaceService) return { error: 'WorkspaceService is not available.' };
                if (selfUpgradeService && selfUpgradeService.requiresPermission(args.filePath)) {
                    const proposal = selfUpgradeService.stageProposal({
                        filePath: args.filePath,
                        operation: 'edit',
                        targetContent: args.targetContent,
                        replacementContent: args.replacementContent,
                        reason: args.reason || `Edit protected source file ${args.filePath}`,
                        userId,
                        channelId
                    });
                    return {
                        status: 'pending_owner_approval',
                        proposalId: proposal.id,
                        filePath: proposal.filePath,
                        message: `Staged self-upgrade proposal [${proposal.id}] for "${proposal.filePath}". Explain the fix/upgrade to Lance and ask him to tap the Approve button or send "approve ${proposal.id}" in DM to apply it.`
                    };
                }
                return await workspaceService.editFile(args.filePath, args.targetContent, args.replacementContent);
            }

            case 'propose_self_upgrade': {
                if (!selfUpgradeService) return { error: 'SelfUpgradeService is not available.' };
                const proposal = selfUpgradeService.stageProposal({
                    filePath: args.filePath,
                    operation: args.operation === 'write' ? 'write' : 'edit',
                    targetContent: args.targetContent,
                    replacementContent: args.replacementContent,
                    content: args.content,
                    reason: args.reason,
                    userId,
                    channelId
                });
                return {
                    status: 'pending_owner_approval',
                    proposalId: proposal.id,
                    filePath: proposal.filePath,
                    reason: proposal.reason,
                    message: `Staged self-upgrade proposal [${proposal.id}] for "${proposal.filePath}". A permission request card will be shown to Lance; he can tap the Approve button or send "approve ${proposal.id}" in DM.`
                };
            }

            case 'read_discord_channel': {
                if (!channelHistory) return { error: 'ChannelHistoryService is not available.' };
                const targetCh = channelHistory.resolveTargetChannel(args.target || '');
                if (!targetCh) {
                    return { error: `Could not find a readable text channel matching "${args.target}". Connected servers: col (873791689939107861), rodericks (1422544961597083712), BANORANTTT (1484106877708013608).` };
                }

                const cursorId = args.afterMessageId || automationState?.channelCursors?.[targetCh.id] || null;
                const ownerIds = ownerAvailability?.getOwnerIds?.()
                    || config?.discord?.allowedUserIds
                    || (userId ? [userId] : []);
                const data = await channelHistory.fetchRecentTranscript(targetCh, args.limit || 20, cursorId, ownerIds);

                if (automationState && data.latestMessageId) {
                    automationState.channelCursors = automationState.channelCursors || {};
                    automationState.channelCursors[targetCh.id] = data.latestMessageId;
                }

                const availState = ownerAvailability ? ownerAvailability.getAvailabilityState() : null;
                const ownerIsAvailable = availState?.state === 'AVAILABLE';
                const noOtherUserActivity = Boolean(
                    automationState &&
                    cursorId &&
                    (data.newMessageCount === 0 || data.nonOwnerNewMessageCount === 0 || data.ownerPostedInNewBatch || ownerIsAvailable)
                );

                if (channelCheckStats) {
                    channelCheckStats.checkedChannels += 1;
                    if (cursorId) channelCheckStats.hadBaselineCursor = true;
                    if (!noOtherUserActivity) {
                        channelCheckStats.totalNewMessages += (data.nonOwnerNewMessageCount ?? data.newMessageCount ?? 0);
                    }
                }

                if (noOtherUserActivity) {
                    return {
                        server: data.guildName,
                        channel: `#${data.channelName}`,
                        channelId: targetCh.id,
                        status: 'NO_ALERT_NEEDED',
                        newMessageCount: 0,
                        ownerAvailability: availState?.state || 'UNKNOWN',
                        message: data.ownerPostedInNewBatch || ownerIsAvailable
                            ? 'Lance is currently active/AVAILABLE or already participating in this channel. Do NOT send a notification; reply starting with [NO_ALERT].'
                            : 'No new messages from other users in this channel since the last check. Reply starting with [NO_ALERT].'
                    };
                }

                return {
                    server: data.guildName,
                    channel: `#${data.channelName}`,
                    channelId: targetCh.id,
                    messageCount: data.messageCount,
                    newMessageCount: data.newMessageCount,
                    nonOwnerNewMessageCount: data.nonOwnerNewMessageCount,
                    transcript: (cursorId && data.newMessageCount > 0 ? data.newTranscript : data.transcript) || '(No recent messages)'
                };
            }

            case 'post_discord_message': {
                const authErr = ensureOwnerModerationAuth();
                if (authErr) return authErr;
                if (!channelHistory) return { error: 'ChannelHistoryService is not available.' };
                if (!args.message || !args.message.trim()) {
                    return { error: 'Message content cannot be empty.' };
                }
                const targetCh = channelHistory.resolveTargetChannel(args.target || '');
                if (!targetCh) {
                    return { error: `Could not find a readable text channel matching "${args.target}". Connected servers: col (873791689939107861), rodericks (1422544961597083712), BANORANTTT (1484106877708013608).` };
                }
                if (!targetCh.isTextBased()) {
                    return { error: `Channel "${targetCh.name}" is not text-based.` };
                }
                const sent = await targetCh.send(args.message.trim());
                return {
                    success: true,
                    messageId: sent.id,
                    server: targetCh.guild?.name || 'Direct Messages',
                    channel: `#${targetCh.name || 'channel'}`,
                    content: args.message.trim()
                };
            }

            case 'delete_discord_message': {
                const authErr = ensureOwnerModerationAuth();
                if (authErr) return authErr;

                const targetCh = await resolveDiscordTargetChannel(args.target);
                if (!targetCh) {
                    return { error: `Could not find a Discord DM or channel matching "${args.target || channelId || 'current'}".` };
                }
                if (typeof targetCh.isTextBased === 'function' && !targetCh.isTextBased()) {
                    return { error: `Channel "${targetCh.name || targetCh.id}" is not text-based.` };
                }

                const requestedCount = Math.max(1, Math.min(10, parseInt(args.count, 10) || 1));
                const targets = await resolveTargetMessages(targetCh, args.messageId, {
                    defaultMode: 'last_bot',
                    count: requestedCount
                });
                if (!targets || targets.length === 0) {
                    return { error: `No matching message (${args.messageId || 'last_bot'}) found in ${targetCh.guild ? '#' + targetCh.name : 'Direct Messages'}.` };
                }

                const isChannelDM = !targetCh.guild || (typeof targetCh.isDMBased === 'function' && targetCh.isDMBased());
                const botId = client?.user?.id;
                const deletedIds = [];
                const failures = [];

                for (const msg of targets) {
                    if (isChannelDM && botId && msg.author?.id && msg.author.id !== botId) {
                        failures.push(`${msg.id}: Discord only allows ZenBot to delete its own messages inside DMs.`);
                        continue;
                    }
                    try {
                        await msg.delete();
                        deletedIds.push(msg.id);
                    } catch (err) {
                        failures.push(`${msg.id}: ${err.message}`);
                    }
                }

                if (deletedIds.length === 0) {
                    return { error: `Failed to delete message(s): ${failures.join('; ')}` };
                }

                return {
                    success: true,
                    deletedCount: deletedIds.length,
                    deletedIds,
                    messageId: deletedIds[0],
                    channel: targetCh.guild ? `#${targetCh.name}` : 'Direct Messages',
                    warnings: failures.length > 0 ? failures : undefined
                };
            }

            case 'edit_discord_message': {
                const authErr = ensureOwnerModerationAuth();
                if (authErr) return authErr;

                if (!args.newContent || !String(args.newContent).trim()) {
                    return { error: 'newContent is required to edit a message.' };
                }

                const targetCh = await resolveDiscordTargetChannel(args.target);
                if (!targetCh) {
                    return { error: `Could not find a Discord DM or channel matching "${args.target || channelId || 'current'}".` };
                }

                const targets = await resolveTargetMessages(targetCh, args.messageId, { defaultMode: 'last_bot', count: 1 });
                if (!targets || targets.length === 0) {
                    return { error: `No matching ZenBot message found to edit.` };
                }

                const msg = targets[0];
                await msg.edit(String(args.newContent).trim());
                return {
                    success: true,
                    messageId: msg.id,
                    channel: targetCh.guild ? `#${targetCh.name}` : 'Direct Messages',
                    newContent: String(args.newContent).trim()
                };
            }

            case 'react_discord_message': {
                const authErr = ensureOwnerModerationAuth();
                if (authErr) return authErr;

                if (!args.emoji || !String(args.emoji).trim()) {
                    return { error: 'emoji is required to react to a message.' };
                }

                const targetCh = await resolveDiscordTargetChannel(args.target);
                if (!targetCh) {
                    return { error: `Could not find a Discord DM or channel matching "${args.target || channelId || 'current'}".` };
                }

                const targets = await resolveTargetMessages(targetCh, args.messageId, { defaultMode: 'last_any', count: 1 });
                if (!targets || targets.length === 0) {
                    return { error: `No matching message found to react to.` };
                }

                const msg = targets[0];
                await msg.react(String(args.emoji).trim());
                return {
                    success: true,
                    messageId: msg.id,
                    emoji: String(args.emoji).trim(),
                    channel: targetCh.guild ? `#${targetCh.name}` : 'Direct Messages'
                };
            }

            case 'set_owner_availability': {
                if (!ownerAvailability) return { error: 'OwnerAvailabilityService is not available.' };
                const stateArg = (args.state || 'status').toLowerCase().trim();
                if (stateArg === 'status' || stateArg === 'check' || stateArg === 'get' || stateArg === 'current') {
                    const current = ownerAvailability.getAvailabilityState();
                    return {
                        success: true,
                        readOnly: true,
                        state: current.state,
                        confidence: current.confidence,
                        reason: current.reason,
                        manualUntil: current.manualUntil || null
                    };
                }
                if (stateArg === 'online' || stateArg === 'available' || stateArg === 'on' || stateArg === 'active') {
                    ownerAvailability.suppressChannel('global', 60 * 60 * 1000);
                    const res = ownerAvailability.setManualState('on', args.reason || 'Active (confirmed by Lance)');
                    return {
                        success: true,
                        state: 'AVAILABLE',
                        message: res.message || 'Status set to AVAILABLE. AFK auto-replies to friends are suppressed.'
                    };
                }
                const res = ownerAvailability.setManualState(stateArg, args.reason || null);
                if (res.error) return { error: res.error };
                return {
                    success: true,
                    state: res.state,
                    message: res.message
                };
            }

            case 'control_bot_lifecycle': {
                const authErr = ensureOwnerModerationAuth();
                if (authErr) return authErr;

                const action = String(args.action || '').toLowerCase().trim();
                if (action === 'standby' || action === 'pause' || action === 'sleep') {
                    return lifecycle.applyStandbyMode(secConfig, { client, reason: args.reason || null });
                }
                if (action === 'maintenance' || action === 'maint') {
                    return lifecycle.applyMaintenanceMode(secConfig, { client, reason: args.reason || null });
                }
                if (action === 'wake' || action === 'resume' || action === 'online' || action === 'maintenance_off') {
                    return lifecycle.applyWakeMode(secConfig, { client, botProfileService });
                }
                if (action === 'shutdown_maintenance') {
                    return lifecycle.scheduleShutdown(secConfig, {
                        client,
                        ownerAvailability,
                        reminderService,
                        automationService,
                        pcBridgeServer,
                        withMaintenance: true,
                        reason: args.reason || null,
                        skipExit
                    });
                }
                if (action === 'shutdown' || action === 'off' || action === 'stop' || action === 'poweroff') {
                    return lifecycle.scheduleShutdown(secConfig, {
                        client,
                        ownerAvailability,
                        reminderService,
                        automationService,
                        pcBridgeServer,
                        skipExit
                    });
                }
                if (action === 'restart' || action === 'reboot') {
                    return lifecycle.scheduleRestart(secConfig, {
                        client,
                        ownerAvailability,
                        reminderService,
                        automationService,
                        pcBridgeServer,
                        notifyChannelId: channelId,
                        notifyUserId: userId,
                        restartReason: args.reason || 'Restart requested by Lance',
                        skipExit
                    });
                }
                return { error: `Unknown lifecycle action "${args.action}". Use "standby", "maintenance", "maintenance_off", "wake", "shutdown", "shutdown_maintenance", or "restart".` };
            }

            case 'list_directory': {
                if (isCloud) {
                    const remote = await runViaBridgeIfCloud('list_directory', { dirPath: args.dirPath || args.path || '.', depth: args.depth || 1 });
                    return remote?.__bridgeError ? { error: remote.error } : remote;
                }
                if (!workspaceService) return { error: 'WorkspaceService is not available.' };
                return await workspaceService.listDirectory(args.dirPath || args.path || '.', args.depth || 1);
            }

            case 'search_files': {
                if (isCloud) {
                    const remote = await runViaBridgeIfCloud('search_files', { query: args.query, dirPath: args.dirPath || args.path || args.file || '.' });
                    return remote?.__bridgeError ? { error: remote.error } : remote;
                }
                if (!workspaceService) return { error: 'WorkspaceService is not available.' };
                return await workspaceService.searchFiles(args.query, args.dirPath || args.path || args.file || '.', 20);
            }

            case 'find_files': {
                if (isCloud) {
                    const remote = await runViaBridgeIfCloud('find_files', { query: args.query, location: args.location || 'all' });
                    return remote?.__bridgeError ? { error: remote.error } : remote;
                }
                if (!workspaceService) return { error: 'WorkspaceService is not available.' };
                return await workspaceService.findFilesByName(args.query, args.location || 'all', 25);
            }

            case 'send_file_to_owner': {
                if (!client || !userId) return { error: 'Discord client or owner userId is not available.' };

                const ownerUser = await client.users.fetch(userId);
                if (!ownerUser) {
                    return { error: `Could not fetch Discord user ${userId}.` };
                }
                if (!secConfig.security.isAuthorizedOwner({ userId: ownerUser.id, username: ownerUser.username })) {
                    logger.warn(`[SECURITY BLOCK] Recipient mismatch on send_file_to_owner: id=${ownerUser.id}, username=${ownerUser.username}`);
                    return { error: `🔒 High-Security Vault Lock: Recipient account (${ownerUser.username} / ${ownerUser.id}) failed owner verification.` };
                }

                if (isCloud) {
                    const dedupKey = `remote:${args.filePath}`;
                    if (sentFilesInTurn?.has(dedupKey)) {
                        return { success: true, alreadySent: true, fileName: path.basename(args.filePath || 'file'), suppressTextNotification: true };
                    }
                    const remote = await runViaBridgeIfCloud('fetch_file_bytes', { filePath: args.filePath });
                    if (remote?.__bridgeError) return { error: remote.error };
                    if (!remote?.base64 || !remote?.fileName) {
                        return { error: 'PC Companion returned an empty file payload.' };
                    }
                    const fileBuffer = Buffer.from(remote.base64, 'base64');
                    await ownerUser.send({
                        content: args.caption ? `${args.caption}\n📎 \`${remote.fileName}\`` : `📎 **File from your PC:** \`${remote.fileName}\``,
                        files: [{ attachment: fileBuffer, name: remote.fileName }]
                    });
                    sentFilesInTurn?.add(dedupKey);
                    return {
                        success: true,
                        fileName: remote.fileName,
                        sizeBytes: remote.sizeBytes || fileBuffer.length,
                        deliveredToDM: userId,
                        viaBridge: true,
                        suppressTextNotification: true
                    };
                }

                if (!workspaceService) return { error: 'WorkspaceService is not available.' };

                const fullPath = workspaceService.resolveReadPath(args.filePath);
                if (!fs.existsSync(fullPath)) {
                    return { error: `File not found: "${args.filePath}". Use find_files first to verify the exact path.` };
                }
                const stat = fs.statSync(fullPath);
                if (!stat.isFile()) {
                    return { error: `"${args.filePath}" is a directory, not a file.` };
                }
                const maxBytes = 25 * 1024 * 1024;
                if (stat.size > maxBytes) {
                    return { error: `File "${path.basename(fullPath)}" is ${(stat.size / (1024 * 1024)).toFixed(2)} MB, which exceeds Discord's 25 MB upload limit.` };
                }

                const fileName = path.basename(fullPath);
                if (sentFilesInTurn?.has(fullPath)) {
                    return { success: true, alreadySent: true, fileName, suppressTextNotification: true };
                }

                await ownerUser.send({
                    content: args.caption ? `${args.caption}\n📎 \`${fileName}\`` : `📎 **File from your PC:** \`${fileName}\``,
                    files: [fullPath]
                });
                sentFilesInTurn?.add(fullPath);

                return {
                    success: true,
                    fileName,
                    sizeBytes: stat.size,
                    deliveredToDM: userId,
                    suppressTextNotification: true
                };
            }

            case 'remember_fact': {
                if (!memoryManager?.facts) return { error: 'FactStore is not available.' };
                const entry = memoryManager.facts.addFact(args.fact, args.category || null);
                return {
                    success: true,
                    factId: entry.id,
                    category: entry.category,
                    fact: entry.fact
                };
            }

            case 'save_preference': {
                if (!memoryManager?.preferences) return { error: 'PreferenceStore is not available.' };
                const item = memoryManager.preferences.addPreference(args.rule, args.category || 'workflow', 'agent');
                if (!item) return { error: 'Preference rule is too short or invalid.' };
                return {
                    success: true,
                    preferenceId: item.id,
                    category: item.category,
                    rule: item.rule
                };
            }

            case 'search_memory': {
                if (!memoryManager) return { error: 'MemoryManager is not available.' };
                const q = args.query || '';
                return {
                    query: q,
                    facts: memoryManager.facts?.search(q, 5) || [],
                    preferences: (memoryManager.preferences?.listPreferences() || []).filter(p => !q || p.rule.toLowerCase().includes(q.toLowerCase())).slice(0, 8),
                    projects: memoryManager.projects?.getRelevantProjects(q) || [],
                    episodicMatches: (memoryManager.episodic?.retrieve(q, 5, { isDM: true, includeGuild: true }) || []).map(m => ({
                        date: m.date,
                        scope: m.scope || 'unknown',
                        role: m.role,
                        excerpt: (m.content || '').slice(0, 220)
                    }))
                };
            }

            case 'set_persona_mode': {
                const mode = (args.mode || 'formal').toLowerCase().trim();
                let level = args.humorLevel !== undefined ? parseInt(args.humorLevel, 10) : NaN;
                if (isNaN(level)) {
                    if (mode === 'formal' || mode === 'serious' || mode === 'professional') level = 0;
                    else if (mode === 'casual') level = 1;
                    else if (mode === 'humorous' || mode === 'playful') level = 3;
                    else level = 0;
                }
                level = Math.max(0, Math.min(5, level));
                if (config?.persona) {
                    config.persona.humorIntensity = level;
                }
                const ruleText = args.rule || (level === 0
                    ? 'Operate strictly as a formal, professional, and direct personal agent. Do not make jokes, roast files, or use sarcastic banter.'
                    : `Operate in ${mode} mode (humor intensity ${level}).`);
                if (memoryManager?.preferences) {
                    memoryManager.preferences.addPreference(ruleText, 'communication', 'agent');
                }
                return {
                    success: true,
                    mode,
                    humorLevel: level,
                    ruleSaved: ruleText
                };
            }

            case 'update_project_task': {
                if (!memoryManager?.projects) return { error: 'ProjectStore is not available.' };
                const action = (args.action || 'add').toLowerCase().trim();
                if (action === 'complete' || action === 'done' || action === 'remove') {
                    const res = memoryManager.projects.completeTask(args.project, args.task);
                    if (!res.project) return { error: `No tracked project found matching "${args.project}".` };
                    if (!res.removed) return { error: `No matching task found for "${args.task}" on project "${res.project.name}".` };
                    return { success: true, project: res.project.name, completedTask: res.removed, remainingTasks: res.project.tasks.length };
                }
                const updated = memoryManager.projects.addTask(args.project, args.task);
                if (!updated) return { error: `No tracked project found matching "${args.project}".` };
                return { success: true, project: updated.name, addedTask: args.task, totalTasks: updated.tasks.length };
            }

            case 'run_command': {
                if (!workspaceService) return { error: 'WorkspaceService is not available.' };
                return await workspaceService.runCommand(args.command);
            }

            case 'set_reminder': {
                if (!reminderService) return { error: 'ReminderService is not available.' };
                const parsed = reminderService.parseNaturalTime(args.timeString);
                if (!parsed) {
                    return { error: `Could not understand time format: "${args.timeString}". Try "in 30 mins", "in 2h", "tomorrow at 9am", "at 5pm", or a repeating rule like "every weekday at 8am" / "every day at 8am".` };
                }
                const rem = reminderService.addReminder({
                    userId,
                    channelId,
                    isDM,
                    task: args.task,
                    dueAt: parsed.timestamp,
                    dueTimeStr: parsed.formatted,
                    repeat: parsed.repeat || null
                });
                return {
                    success: true,
                    reminderId: rem.id,
                    task: rem.task,
                    scheduledFor: rem.dueTimeStr,
                    repeats: rem.repeat ? reminderService.describeRepeat(rem.repeat) : null
                };
            }

            case 'list_reminders': {
                if (!reminderService) return { error: 'ReminderService is not available.' };
                const list = reminderService.listReminders(userId);
                return {
                    count: list.length,
                    reminders: list.map((r, i) => ({
                        index: i + 1,
                        id: r.id,
                        task: r.task,
                        dueAt: r.dueTimeStr,
                        repeats: r.repeat ? reminderService.describeRepeat(r.repeat) : null
                    }))
                };
            }

            case 'delete_reminder': {
                if (!reminderService) return { error: 'ReminderService is not available.' };
                return reminderService.deleteReminder(args.id, userId);
            }

            case 'schedule_automation': {
                if (!automationService) return { error: 'AutomationService is not available.' };
                try {
                    const auto = automationService.addAutomation({
                        name: args.name,
                        scheduleStr: args.scheduleStr,
                        prompt: args.prompt,
                        url: args.url,
                        userId,
                        channelId,
                        isDM
                    });
                    return {
                        success: true,
                        automationId: auto.id,
                        name: auto.name,
                        schedule: auto.scheduleStr,
                        nextRun: new Date(auto.scheduleMeta.nextRun).toLocaleString()
                    };
                } catch (e) {
                    return { error: e.message };
                }
            }

            case 'list_automations': {
                if (!automationService) return { error: 'AutomationService is not available.' };
                const list = automationService.listAutomations(userId);
                return {
                    count: list.length,
                    automations: list.map((a, i) => ({
                        index: i + 1,
                        id: a.id,
                        name: a.name,
                        schedule: a.scheduleStr,
                        nextRun: new Date(a.scheduleMeta?.nextRun || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                        lastRun: a.lastRun ? new Date(a.lastRun).toLocaleString() : 'Never',
                        lastStatus: a.lastStatus,
                        lastResult: a.lastResult ? String(a.lastResult).slice(0, 400) : null
                    }))
                };
            }

            case 'delete_automation': {
                if (!automationService) return { error: 'AutomationService is not available.' };
                return automationService.deleteAutomation(args.id, userId);
            }

            case 'manage_daily_routine': {
                if (!dailyStore) return { error: 'DailyStore is not available.' };
                const action = String(args.action || 'list').toLowerCase().trim();
                if (action === 'list') {
                    const now = Date.now();
                    const routines = dailyStore.listRoutines({ includeDisabled: true }) || [];
                    let pendingIds = new Set();
                    try {
                        pendingIds = new Set((dailyStore.getPendingRoutinesForNow(now) || []).map(r => r.id));
                    } catch (e) {}
                    return {
                        count: routines.length,
                        routines: routines.map(r => ({
                            id: r.id,
                            name: r.name,
                            category: r.category,
                            enabled: Boolean(r.enabled),
                            streak: Number(r.streak) || 0,
                            resetHour: r.reset_hour,
                            resetMinute: r.reset_minute,
                            daysOfWeek: r.days_of_week,
                            pending: pendingIds.has(r.id),
                            snoozedUntil: Number(r.snoozed_until) || 0,
                            lastCompletedCycle: r.last_completed_cycle || null,
                            lastCompletedAt: r.last_completed_at || null
                        }))
                    };
                }
                if (action === 'complete' || action === 'done') {
                    if (!args.id) return { error: 'Routine id is required for complete.' };
                    const routine = dailyStore.completeRoutine(String(args.id));
                    if (!routine) return { error: `Routine "${args.id}" not found.` };
                    return {
                        success: true,
                        id: routine.id,
                        name: routine.name,
                        streak: Number(routine.streak) || 0,
                        lastCompletedCycle: routine.last_completed_cycle
                    };
                }
                if (action === 'snooze') {
                    if (!args.id) return { error: 'Routine id is required for snooze.' };
                    const rawHours = Number(args.snoozeHours);
                    const hours = Number.isFinite(rawHours) && rawHours > 0 ? rawHours : 2;
                    const routine = dailyStore.snoozeRoutine(String(args.id), hours * 60 * 60 * 1000);
                    if (!routine) return { error: `Routine "${args.id}" not found.` };
                    return {
                        success: true,
                        id: routine.id,
                        name: routine.name,
                        snoozedHours: hours,
                        snoozedUntil: routine.snoozed_until
                    };
                }
                if (action === 'add') {
                    if (!args.name || !String(args.name).trim()) return { error: 'Routine name is required for add.' };
                    const resetHour = Number.isFinite(Number(args.resetHour)) ? Math.max(0, Math.min(23, Math.trunc(Number(args.resetHour)))) : 4;
                    const resetMinute = Number.isFinite(Number(args.resetMinute)) ? Math.max(0, Math.min(59, Math.trunc(Number(args.resetMinute)))) : 0;
                    try {
                        const routine = dailyStore.upsertRoutine({
                            id: args.id ? String(args.id) : undefined,
                            name: String(args.name).trim(),
                            category: args.category ? String(args.category).trim() : 'general',
                            resetHour,
                            resetMinute,
                            daysOfWeek: args.daysOfWeek !== undefined && args.daysOfWeek !== null ? args.daysOfWeek : '*',
                            timezone: secConfig?.ownerTimezone || 'Asia/Manila'
                        });
                        if (!routine) return { error: 'DailyStore is unavailable.' };
                        return {
                            success: true,
                            id: routine.id,
                            name: routine.name,
                            category: routine.category,
                            resetHour: routine.reset_hour,
                            resetMinute: routine.reset_minute,
                            daysOfWeek: routine.days_of_week,
                            enabled: Boolean(routine.enabled)
                        };
                    } catch (e) {
                        return { error: e.message };
                    }
                }
                if (action === 'toggle') {
                    if (!args.id) return { error: 'Routine id is required for toggle.' };
                    const routine = dailyStore.toggleRoutine(String(args.id));
                    if (!routine) return { error: `Routine "${args.id}" not found.` };
                    return { success: true, id: routine.id, name: routine.name, enabled: Boolean(routine.enabled) };
                }
                if (action === 'delete' || action === 'remove') {
                    if (!args.id) return { error: 'Routine id is required for delete.' };
                    const deleted = dailyStore.deleteRoutine(String(args.id));
                    if (!deleted) return { error: `Routine "${args.id}" not found.` };
                    return { success: true, id: String(args.id), deleted: true };
                }
                return { error: `Unknown manage_daily_routine action "${args.action}". Use list, complete, snooze, add, toggle, or delete.` };
            }

            case 'manage_vip_contact': {
                if (!dailyStore) return { error: 'DailyStore is not available.' };
                const action = String(args.action || 'list').toLowerCase().trim();
                if (action === 'list') {
                    const contacts = dailyStore.listVipContacts({ source: args.source || undefined }) || [];
                    return {
                        count: contacts.length,
                        contacts: contacts.map(c => ({
                            id: c.id,
                            name: c.name,
                            source: c.source,
                            discordUserId: c.discord_user_id || null,
                            channelId: c.channel_id || null,
                            nudgeDelayMins: Number(c.nudge_delay_mins) || 45,
                            enabled: Boolean(c.enabled)
                        }))
                    };
                }
                if (action === 'add') {
                    const name = args.name ? String(args.name).trim() : '';
                    if (!name) return { error: 'VIP contact name is required for add.' };
                    const rawDelay = Number(args.nudgeDelayMins);
                    const nudgeDelayMins = Number.isFinite(rawDelay) && rawDelay > 0 ? Math.trunc(rawDelay) : 45;
                    try {
                        const contact = dailyStore.upsertVipContact({
                            name,
                            source: args.source ? String(args.source).toLowerCase().trim() : 'discord',
                            discordUserId: args.discordUserId ? String(args.discordUserId) : null,
                            channelId: args.channelId ? String(args.channelId) : null,
                            nudgeDelayMins
                        });
                        if (!contact) return { error: 'DailyStore is unavailable.' };
                        return {
                            success: true,
                            id: contact.id,
                            name: contact.name,
                            source: contact.source,
                            discordUserId: contact.discord_user_id || null,
                            channelId: contact.channel_id || null,
                            nudgeDelayMins: Number(contact.nudge_delay_mins) || 45
                        };
                    } catch (e) {
                        return { error: e.message };
                    }
                }
                if (action === 'remove' || action === 'delete') {
                    if (!args.id) return { error: 'VIP contact id is required for remove.' };
                    const removed = dailyStore.removeVipContact(String(args.id));
                    if (!removed) return { error: `VIP contact "${args.id}" not found.` };
                    return { success: true, id: String(args.id), removed: true };
                }
                return { error: `Unknown manage_vip_contact action "${args.action}". Use list, add, or remove.` };
            }

            case 'manage_unanswered': {
                if (!dailyStore) return { error: 'DailyStore is not available.' };
                const action = String(args.action || 'list').toLowerCase().trim();
                if (action === 'list') {
                    const items = dailyStore.getPendingUnanswered(Date.now()) || [];
                    return {
                        count: items.length,
                        items: items.map(item => ({
                            id: item.id,
                            source: item.source,
                            senderName: item.sender_name || item.senderName || 'Unknown',
                            channelId: item.channel_id || null,
                            snippet: item.snippet || '',
                            receivedAt: item.received_at || item.receivedAt || null,
                            nudgeAt: item.nudge_at || null,
                            snoozedUntil: item.snoozed_until || 0
                        }))
                    };
                }
                if (action === 'mark_replied' || action === 'replied' || action === 'done') {
                    if (!args.id) return { error: 'Unanswered message id is required.' };
                    const item = dailyStore.markUnansweredStatus(String(args.id), 'replied');
                    if (!item) return { error: `Unanswered message "${args.id}" not found.` };
                    return { success: true, id: item.id, status: item.status };
                }
                if (action === 'snooze') {
                    if (!args.id) return { error: 'Unanswered message id is required for snooze.' };
                    const rawHours = Number(args.snoozeHours);
                    const hours = Number.isFinite(rawHours) && rawHours > 0 ? rawHours : 1;
                    const item = dailyStore.snoozeUnanswered(String(args.id), hours * 60 * 60 * 1000);
                    if (!item) return { error: `Unanswered message "${args.id}" not found.` };
                    return { success: true, id: item.id, snoozedHours: hours, snoozedUntil: item.snoozed_until };
                }
                if (action === 'dismiss') {
                    if (!args.id) return { error: 'Unanswered message id is required for dismiss.' };
                    const item = dailyStore.markUnansweredStatus(String(args.id), 'dismissed');
                    if (!item) return { error: `Unanswered message "${args.id}" not found.` };
                    return { success: true, id: item.id, status: item.status };
                }
                return { error: `Unknown manage_unanswered action "${args.action}". Use list, mark_replied, snooze, or dismiss.` };
            }

            case 'add_commitment': {
                if (!dailyStore) return { error: 'DailyStore is not available.' };
                const what = String(args.what || '').trim();
                if (!what) return { error: 'Commitment "what" is required.' };
                let dueAt = null;
                if (args.due !== undefined && args.due !== null && String(args.due).trim() !== '') {
                    const rawDue = typeof args.due === 'string' ? args.due.trim() : args.due;
                    if (typeof rawDue === 'number' && Number.isFinite(rawDue)) {
                        dueAt = Math.trunc(rawDue);
                    } else if (/^\d{10,13}$/.test(String(rawDue))) {
                        const n = Number(rawDue);
                        dueAt = String(rawDue).length <= 10 ? n * 1000 : n;
                    } else {
                        let natural = null;
                        if (reminderService && typeof reminderService.parseNaturalTime === 'function') {
                            natural = reminderService.parseNaturalTime(String(rawDue));
                        }
                        if (natural) {
                            if (natural.repeat) {
                                return { error: `Commitments cannot repeat. Use set_reminder instead for repeating rules like "${args.due}".` };
                            }
                            dueAt = natural.timestamp;
                        } else {
                            const parsed = Date.parse(String(rawDue));
                            if (!Number.isFinite(parsed)) {
                                return { error: `Could not parse due date "${args.due}". Use ISO date, Unix ms, or a natural date like "tomorrow at 5pm".` };
                            }
                            dueAt = parsed;
                        }
                    }
                }
                try {
                    const commitment = dailyStore.addCommitment({
                        what,
                        dueAt,
                        source: isDM ? 'dm' : 'discord',
                        origin: isDM ? 'discord_dm' : 'discord_channel',
                        sensitivity: 'private',
                        tainted: trustContext?.tainted ? 1 : 0
                    });
                    if (!commitment) return { error: 'DailyStore is unavailable.' };
                    return {
                        success: true,
                        id: commitment.id,
                        what: commitment.what,
                        dueAt: commitment.due_at,
                        status: commitment.status
                    };
                } catch (e) {
                    return { error: e.message };
                }
            }

            case 'manage_commitment': {
                if (!dailyStore) return { error: 'DailyStore is not available.' };
                const action = String(args.action || 'list').toLowerCase().trim();
                const openCommitments = () => (dailyStore.listOpenCommitments() || []).map(c => ({
                    id: c.id,
                    what: c.what,
                    dueAt: c.due_at || null,
                    snoozedUntil: Number(c.snoozed_until) || 0,
                    status: c.status
                }));
                if (action === 'list') {
                    const commitments = openCommitments();
                    return { success: true, count: commitments.length, commitments };
                }
                if (action !== 'done' && action !== 'snooze' && action !== 'cancel') {
                    return { error: `Unknown manage_commitment action "${args.action}". Use list, done, snooze, or cancel.` };
                }
                const query = args.query === undefined || args.query === null ? '' : String(args.query).trim();
                const match = query ? dailyStore.findOpenCommitment(query) : null;
                if (!match) {
                    const commitments = openCommitments();
                    return {
                        success: false,
                        error: `No single open commitment matches "${query}". Ask Lance which one he means.`,
                        commitments
                    };
                }
                if (action === 'done') {
                    const row = dailyStore.completeCommitment(match.id);
                    if (!row) return { error: `Commitment "${match.id}" could not be marked done.` };
                    return { success: true, id: row.id, what: row.what, status: row.status };
                }
                if (action === 'snooze') {
                    const rawHours = Number(args.snoozeHours);
                    const hours = Number.isFinite(rawHours) && rawHours > 0 ? rawHours : 1;
                    const row = dailyStore.snoozeCommitment(match.id, hours * 60 * 60 * 1000);
                    if (!row) return { error: `Commitment "${match.id}" could not be snoozed.` };
                    return {
                        success: true,
                        id: row.id,
                        what: row.what,
                        snoozedHours: hours,
                        snoozedUntil: row.snoozed_until
                    };
                }
                const row = dailyStore.cancelCommitment(match.id);
                if (!row) return { error: `Commitment "${match.id}" could not be cancelled.` };
                return { success: true, id: row.id, what: row.what, status: row.status };
            }

            case 'get_daily_brief': {
                if (!dailyBriefService) return { error: 'DailyBriefService is not available.' };
                const payload = await dailyBriefService.buildBriefPayload(Date.now());
                const embeds = (payload?.embeds || []).map(e => (typeof e?.toJSON === 'function' ? e.toJSON() : e));
                const embed = embeds[0] || {};
                return {
                    success: true,
                    title: embed.title || 'JARVIS Daily Brief',
                    description: embed.description || null,
                    fields: (embed.fields || []).map(f => ({ name: f.name, value: f.value })),
                    footer: embed.footer?.text || null,
                    hasActionButtons: Boolean(payload?.components?.length)
                };
            }

            case 'unlock_tools': {
                const rawCats = String(args.categories || 'all')
                    .toLowerCase()
                    .split(/[,\s]+/)
                    .map(s => s.trim())
                    .filter(Boolean);
                const dmLockActive = Boolean(secConfig.security?.requireDmOnly && !isDM);
                const unlockedSet = new Set();
                if (rawCats.includes('all')) {
                    toolSpecs.forEach(s => {
                        if (dmLockActive && HIGH_SECURITY_TOOLS.has(s.name)) return;
                        if (isCloud && CLOUD_BLOCKED_TOOLS.has(s.name)) return;
                        unlockedSet.add(s.name);
                    });
                } else {
                    for (const cat of rawCats) {
                        if (dmLockActive && (cat === 'files' || cat === 'code_edit')) continue;
                        const list = TOOL_CATEGORIES[cat];
                        if (list) {
                            list.forEach(n => {
                                if (isCloud && CLOUD_BLOCKED_TOOLS.has(n)) return;
                                unlockedSet.add(n);
                            });
                        }
                    }
                }
                const withheld = trustContext?.tainted
                    ? Array.from(unlockedSet).filter(n => TAINT_BLOCKED_TOOLS.has(n))
                    : [];
                withheld.forEach(n => unlockedSet.delete(n));
                const withheldNote = withheld.length > 0
                    ? ` Withheld because this request has handled untrusted content: ${withheld.join(', ')}.`
                    : '';
                const unlockedToolNames = Array.from(unlockedSet);
                return {
                    success: unlockedToolNames.length > 0,
                    unlockedCategories: rawCats,
                    unlockedTools: unlockedToolNames,
                    message: unlockedToolNames.length > 0
                        ? `Unlocked tools (${unlockedToolNames.join(', ')}). Proceed to invoke the required tool now.${withheldNote}`
                        : withheldNote
                            ? `No tools unlocked.${withheldNote}`
                            : dmLockActive
                            ? `Personal Vault & file tools are locked to private DMs only (VAULT_REQUIRE_DM_ONLY=true).`
                            : `Unknown category "${args.categories}". Valid categories: files, code_edit, discord, memory, web, scheduling, daily, all.`
                };
            }

            default:
                return { error: `Unknown tool: "${name}"` };
        }
    } catch (err) {
        return { error: err.message };
    } finally {
        // Runs on success and failure alike: error text can carry remote content too
        if (UNTRUSTED_SOURCE_TOOLS.has(name)) {
            trustContext?.taint(`Read untrusted source via ${name}`);
        }
        if (LOCAL_READ_TOOLS.has(name)) {
            trustContext?.markSensitiveRead();
        }
    }
}

module.exports = {
    toolSpecs,
    TOOL_CATEGORIES,
    inferToolNamesForQuery,
    getToolsForQuery,
    isSmallTalk,
    getGroqTools,
    getGeminiTools,
    executeTool
};

