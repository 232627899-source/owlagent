# OwlAgent changelog

[中文](CHANGELOG.md) · [Project home](README.md) · [Downloads](https://github.com/232627899-source/owlagent/releases)

**2026**　[June](#2026-06) · [July](#2026-07) · [August](#2026-08) · [September](#2026-09) · [October](#2026-10) · [November](#2026-11) · [December](#2026-12) · [Latest · QA24](#2027-01-02--qa24)

Daily entries run from oldest to newest. To find a build, see the [release index](#release-index) or search for its full tag with Ctrl+F (⌘F on Mac).

The archive before QA22 summarizes development logs for 115 distinct dates and notes for 54 releases and 7 prereleases. Older tags are listed for reference. Personal information, internal paths and old download links are omitted. Check the public release notes for the features and packages available in each build.

## 2026-06

[Back to top](#owlagent-changelog) · [中文](CHANGELOG.md#2026-06)

### 2026-06-10 · Chat history and original images

- Replies could continue in the background when users switched chats or refreshed the page. Chat history gained search, renaming, pinning and bulk deletion.
- OwlAgent began storing full-resolution images separately for later viewing and migration.
- Fixed accidental sends when users pressed Enter to select Chinese characters. Wide tables stopped getting cut off, and the composer began checking attachment size before sending.

### 2026-06-13 · Messaging and knowledge base imports

- Fixed QR sign-in and message delivery, added more workplace messaging integrations and enabled delivery of task results to phones.
- Knowledge bases gained spreadsheet and PDF imports, multi-keyword search and a bundled component for semantic search in Chinese.
- Added PDF creation and slide-to-PDF conversion with better Chinese font support. Each role gained its own files, memory and skills.

### 2026-06-14 · Scheduled tasks and delivery to the original channel

- Users could schedule tasks in plain language in a chat or messaging app and receive results in the same conversation or channel.
- Messaging integrations could transcribe voice requests through the platform and use external tools to complete tasks.
- OwlAgent began selecting and testing models for seven types of tasks and added video generation from text prompts.
- A September 3 correction clarified that the daily news and weather updates mentioned in June had yet to ship.

### 2026-06-15 · Slide layouts and document formatting

- Added slide layouts for key figures, bar charts, timelines and quotations, with automatic theme selection and text overflow checks on each slide.
- Documents and PDFs gained page numbers, styled table headers and callout boxes. Posters could use the original logo image to preserve its shape.
- Added support for recognizing common video links and checking off tasks directly in chat.

### 2026-06-16 · Tables across pages and media handling

- Table headers began repeating across page breaks. Exports handled irregular tables, nested lists, checkboxes, links and emoji more reliably.
- Text-only models could receive image descriptions. Fixed narration ending too early and incorrect orientation in portrait videos recorded on phones.
- Added permission checks and tests in preparation for local file operations.

### 2026-06-17 · One-time reminders and command confirmation

- Added one-time reminders based on relative times such as half an hour from now.
- The app logged commands and checked their risk levels. Some actions required confirmation, and high-risk actions were blocked.
- Limited the memory used by command output to reduce freezes during large jobs.

### 2026-06-18 · Document fidelity and attachment isolation

- Fixed missing text and interrupted exports caused by special characters in documents, slides, spreadsheets and PDFs. Improved borderless table recognition and Chinese line breaks.
- Separated files by chat, contact and messaging channel to prevent attachments from reaching the wrong recipient.

### 2026-06-20 · Chat imports and long documents

- Users could organize local chat records, extract text and compile a document for their knowledge base. The limit rose to about two million characters per entry or document import.
- Translation, proofreading and editing began processing text paragraph by paragraph to preserve the full document.
- Added automated checks for command permissions, request origin and file access limits.

### 2026-06-25 · Image annotations and legacy documents

- Users could mark edits with a brush, arrows or text. Redrawing removed the annotations and reported errors when an edit failed.
- Improved text extraction by checking the contents of legacy documents and files with incorrect extensions.
- Added fallback to another model during outages and identified the affected service in error messages.

### 2026-06-27 · Audio playback and progress for long replies

- Added music generation and text-to-speech with playback and downloads in chat.
- Long replies gained a live character count. Users could collapse progress details, and shared or exported content included only the final answer.
- Users could edit and resend messages. Long conversations became more responsive.

### 2026-06-28 · A smaller installation and better skill testing

- Image recognition switched to the configured local or online vision model, reducing disk and video memory use while keeping speech recognition available.
- A sample request could show matching skills and near misses. Users could save false matches as test cases.
- Keyword suggestions required approval, and skills could be rolled back to the previous version.

### 2026-06-29 · Skill reference files and editor

- Users could attach documents, spreadsheets and PDFs to a skill. OwlAgent extracted the text and loaded it only when the skill ran.
- The skill editor gained a full-window layout with reordered fields. Poster titles began adjusting to leave room for logos.

### 2026-06-30 · Role setup and sources behind answers

- This build offered eight preset roles during account setup. Each role had its own memory and reference material and could be reset individually.
- Users could choose keyword, semantic or model-based skill matching and adjust its sensitivity.
- Administrators could manage shared references, skills and style preferences. Each answer could show its sources, the skills used and whether it accessed the web.

## 2026-07

[Back to top](#owlagent-changelog) · [中文](CHANGELOG.md#2026-07) · [Releases this month](#july-releases)

### 2026-07-01 · Model sharing and skill editing

- Model requests and web searches gained separate connection settings, including direct connections to model providers in China.
- Users could share model configurations with other roles or users in batches by provider and revoke access later.
- The skill editor could fill in blank fields while preserving existing entries.

### 2026-07-02 · Long-term memory and model comparisons

- Long-term memory gained categories for feedback, projects and references. Users could delete selected memories and search by keywords, meaning or both.
- A new comparison view highlighted where models agreed or differed on the same question. Tasks gained a dedicated to-do list.
- Uploaded audio and video could be transcribed locally. Messaging channels gained controls to limit replies to approved contacts.

### 2026-07-03 · Offline dictation and automatic read-aloud

- Local dictation displayed text as the user spoke, split it at pauses and preserved manual edits during later transcription.
- Users could choose a speech model, local voice or browser voice. Automatic playback read each sentence as it arrived and skipped code and progress details.
- Added local and cloud options for custom voices, with recording requirements shown in the interface.

### 2026-07-04 · Multi-purpose model setup and search indexing

- A single gateway setup could configure chat, coding, image, video, speech and music models. Image, video and speech settings gained Chinese-language forms.
- Knowledge bases began rebuilding their indexes automatically when users switched between local and cloud search models. Color coding distinguished automatic memories from manual entries.

### 2026-07-05 · Multi-model review and task progress

- Expert mode combined independent model responses with anonymous peer review and a final summary. Long tasks displayed the current step and elapsed time.
- The plugins page brought built-in tools together with per-role controls. Administrators could edit tool descriptions and defaults.
- The image gallery gained range selection, a Select All option, batch downloads and clearer errors.

### 2026-07-07 · Browser controls and multi-monitor positioning

- The built-in browser could locate buttons, fields and menu options by their labels, improving form entry and web data extraction.
- Fixed misplaced clicks on displays to the left of or above the primary monitor. The app trimmed blank lines from the start and end of outgoing messages while preserving code formatting.
- Added safeguards against automatically entering sensitive sign-in, payment and verification details.

### 2026-07-08 · Bilingual narration and drafts per chat

- Mixed Chinese and English text could switch voices by sentence, with a fallback when a voice was unavailable. Some providers supported joint setup for speech synthesis and recognition.
- Web results gained publication dates and a fallback search option when the primary service returned no results.
- Each chat saved its own draft so users could resume writing after refreshing or switching conversations.

### 2026-07-09 · Editing slides in chat

- Users could open the slide editor in chat, select slides by thumbnail and preview changes live. Background edits applied only to the selected slide. Saving a copy preserved the original.
- Added radar, doughnut, Gantt and waterfall charts to the layout library.
- Improved failure reports across the web interface, messaging channels, scheduled tasks and external integrations.

### 2026-07-10 · 3D models from text and images

- With a 3D service configured, users could turn a prompt or image into a downloadable model. Long jobs could run in the background and return their results to chat.
- Read-aloud began detecting the language of individual words to improve pronunciation when switching languages mid-sentence.

### 2026-07-11 · Editing imported presentations

- Users could edit text directly in a preview of an imported presentation and save a copy while preserving the original file and untouched formatting.
- Users could edit cells, add rows and columns, and change chart types, titles and data. Number cards, contents entries and footers also became editable.
- Improved chart colors and irregular shapes in previews to match exports more closely.

### 2026-07-12 · Message display and scheduled task results

- Improved text contrast in both themes and aligned code blocks, tables and images across group chats, channel history and the main conversation.
- Copying a reply captured only the visible answer, and read-aloud skipped table separators.
- Scheduled tasks, messaging channels and external integrations gained read-only web search. Users could play videos from scheduled tasks directly in chat.

### 2026-07-13 · Windows upgrades and weekly tasks

- Fixed the Windows updater exiting unexpectedly after folder selection. The window stayed open to show whether the upgrade succeeded.
- Fixed scheduled jobs failing to run on Sundays and added a fallback connection for cloud searches.
- Expanded support for older word-processing formats. Read-aloud skipped decorative heading lines while retaining mathematical symbols in the body.

### 2026-07-16 · Multitrack editing and reversible effects

- Clips gained removable, stackable effects such as speed changes, fades, sharpening and noise reduction. Previews updated immediately, and export rendered the effects.
- Users could edit the text, color, position and size of each automatic caption. The editor warned when speech recognition was unavailable.
- Screen and camera recordings opened in the editor as separate tracks. Imported videos could be moved and resized in the preview for picture-in-picture.

### 2026-07-17 · Recording recovery and timeline editing

- The recorder saved segments as it ran so users could recover recorded footage after an interruption. Reopened projects restored imported media and picture-in-picture clips.
- Caption menus gained voice-over and illustration options. Users could generate videos from images, move clips between tracks and undo those moves.
- Added full-screen preview and audio separation. Caption sizes adapted to portrait and landscape canvases, and dual-track recordings stopped triggering false missing-audio warnings.

### 2026-07-19 · Automatic screen recording edits and high-resolution exports

- OwlAgent could turn screen recordings into editable drafts. Depending on the available models, it added captions, narration, music, a cover and picture-in-picture. Captions shifted to follow cuts.
- Users could drag and resize captions in the preview, with extra bottom clearance in portrait mode. Export options included 1080p, 2K and 4K.
- The installer bundled video processing tools and supported more media formats. Fixed effects, scaling and caption styles disappearing during export.

### 2026-07-20 · Article-to-video generation and background rendering

- OwlAgent could split articles or scripts into shots and combine illustrations, narration and captions into a video.
- Automatic edits could remove filler-only sentences, illustrate key passages and keep captions synchronized with cuts.
- Video jobs moved to the background so users could return after closing or refreshing the page to check progress and results. Camera overlays gained rounded and circular shapes.

### 2026-07-21 · Portrait recording and resumable jobs

- Portrait recording gained presets for the canvas, circular camera overlay and caption placement. A cover based on captions and reference material could fill the first second of the video.
- Picture-in-picture borders were aligned between preview and export. Media cards gained downloads and reversible deletion.
- Comment processing gained pagination, deduplication and resume support. Long jobs showed elapsed time and progress and could retry a stalled step.

### 2026-07-22 · Offline narration and visual search indexing

- The new local speech engine ran offline on a CPU and offered Chinese and English voices. Voice cloning in this build required a cloud service.
- Text from screenshots, embedded images, scanned PDFs and video keyframes could enter the knowledge base. The system reused recognition results to avoid duplicate work.
- Updated PDF components to preserve layouts during translation and improve text recognition in scans.

### 2026-07-23 · Faster video previews and a coding workspace

- Lightweight preview copies were prepared in the background while exports used the original footage. Pre-rendering overlay borders reduced work on each frame.
- Fixed differences in captions, cropping, backgrounds and picture-in-picture effects between preview and export, with automated checks for regressions.
- The coding workspace began showing the task plan, current step and files being modified.

### 2026-07-26 · Image retries and account switching

- Image generation gained automatic retries for temporary network failures and immediate notices for account or quota issues.
- When the active account changed mid-turn, the app stopped saving that turn to keep messages out of the wrong account.
- Dragged images used empty tracks first, and splitting a clip avoided reloading the video preview.

### 2026-07-30 · File backups, comparisons and checks

- The coding workspace backed up files before overwriting them, with line-by-line comparisons, bulk restore and safeguards against overwriting outside edits.
- After code edits, the workspace ran checks and displayed commands and results in the plan. Long chats freed memory and graphics resources as messages scrolled out of view.
- Slide diagrams gained concise labels, and long contents pages grouped adjacent chapters. The interface and documents adopted the same default font.

### 2026-07-31 · Mid-task instructions and versioned backups

- Users could add instructions while a task was running and have them applied to that task.
- Configured models could create and organize assets for websites, games and presentations. Reusable procedures could be saved as skills.
- Coding summaries listed changed files, steps and check results. Backups kept multiple versions, and the comparison view gained line numbers.

## 2026-08

[Back to top](#owlagent-changelog) · [中文](CHANGELOG.md#2026-08) · [Releases this month](#august-releases)

### 2026-08-01 · Background removal in chat and in batches

- Chat and image menus gained background removal with transparent downloads, adjustable edges and batch processing for folders.
- When creating game assets, OwlAgent could isolate character artwork while preserving the original dimensions.

### 2026-08-02 · Project progress and asset inventory

- Each project recorded its plan, requirements, assets and recent changes so users could review progress when reopening it.
- Generated assets were grouped by purpose. When code referenced a missing file, the app flagged the reference and suggested a similar filename.
- Repeated searches that returned no new information prompted the coding assistant to make edits or explain what was blocking progress.

### 2026-08-03 · Task updates and file protection

- Follow-up instructions during coding tasks gained delivery status, and progress remained visible.
- Batch jobs began reporting progress for each file to avoid treating slow files as stalled jobs. Fixed failures to restart interrupted work.
- Presentation output required an explicit request, and tabular data defaulted to spreadsheets. The app warned before deleting assets still in use.

### 2026-08-04 · Live translation and task queues

- The live translation panel displayed source and translated text in languages including Chinese, English, Japanese and Korean. Speech recognition ran locally, while translation required a network connection and could incur charges.
- Small files were processed in groups with results saved along the way. Interrupted jobs could resume with the remaining files.
- New messages queued during organization and translation tasks. Coding tasks continued to accept instructions while running.

### 2026-08-05 · Streaming translation and history export

- Live translation prioritized a faster model and displayed text as it arrived.
- Each translation was saved to history. Users could export entries as a spreadsheet or save the entire session as a document.

### 2026-08-06 · Resuming long document jobs

- Large jobs saved the summary, outline and each completed section so they could resume from the last checkpoint after a restart.
- The app processed source material in chunks and displayed saved sections against the total. Failed sections remained incomplete for retry.

### 2026-08-08 · Stalled jobs and partial results

- Long chat jobs triggered a check after 15 minutes without progress. Resumable jobs restarted from a checkpoint, while others reported an error and retained partial output.
- When processing the same folder again, OwlAgent recognized completed files to avoid duplicate work.

### 2026-08-09 · Parallel processing and launch readiness

- Batch jobs processed larger chunks in parallel and expanded chapters concurrently, with support for models using smaller context windows.
- The launcher waited for the backend to become ready before opening the main interface, reducing connection errors at startup.

### 2026-08-11 · Launch screen

- Opening the launcher immediately displayed a local startup page with an activity indicator.
- The page checked the backend periodically and switched to the main interface when it was ready.

### 2026-08-12 · Editing existing documents and reading large files

- Added in-place editing for documents, spreadsheets, presentations, PDFs, Markdown and plain text. Small edits preserved formatting, and the app backed up files before making changes.
- Reformatting processed long documents paragraph by paragraph and retained the original text where edits failed. Reading selected lines from large files used less memory.
- Model requests, scheduled tasks and messaging replies gained retries for temporary failures and clearer reports for persistent errors.

### 2026-08-14 · Office task plans and output checks

- The app displayed plans and progress for multi-step office tasks, then reopened the generated files for verification before marking each task complete.
- Spreadsheet exports preserved numeric values and working formulas. Suspicious code in imported sheets was treated as text.
- Documents in a folder could be converted, merged or split in batches. One failed file no longer stopped the rest.
- Up to three subagents could work on independent tasks in parallel and combine their results. PDF translation became faster, and long-form narration and read-only queries could run in parallel.

### 2026-08-15 · One-click backup and parallel work

- Added backups for accounts, settings, chats, memory and knowledge bases. The restore process saved the current state first and stopped if validation failed.
- Complex tasks could present several approaches with a recommendation. Interrupted replies could continue from where they stopped.
- Coding subagents worked in separate workspaces. If filenames conflicted during a merge, the app kept both files. The plugins page displayed controls and dependencies.
- Long chats loaded older messages on demand. Pressing Esc closed one dialog at a time.

### 2026-08-16 · Recording and building workflows

- Recording desktop actions produced a draft workflow that users could edit by dragging steps and filling in settings. Added three templates and reusable actions for documents, images, search and other tasks.
- Workflows could run from chat, messaging channels or scheduled tasks. Playback logged each step and restricted sensitive actions such as publishing or payments.
- The plugin catalog expanded to eleven categories to make related functions easier to find and combine.

### 2026-08-17 · Web workflows and guided choices

- Workflows could record clicks, text entry and drop-down choices on web pages. Recorded screenshots could help identify target elements.
- The guided chooser allowed custom entries, skipped steps and revisions. Messaging users could reply with an option number, and interaction reset the timer.
- Document edits paused with a warning if replacement text was missing. Light mode became the default, and dark mode gained better text contrast.

### 2026-08-18 · Workflow history and troubleshooting

- A workflow dashboard and calendar showed run counts, success rates, trends and step logs. Messaging channels supported summaries and failure alerts.
- Added version comparisons, dry runs, exports that omitted credentials and shared templates. Suggested fixes for failed steps required approval before taking effect.
- OwlAgent sent images to a vision model and could read tall screenshots in sections. After repeated tool failures, it stopped retrying and suggested a different approach.

### 2026-08-19 · Workflow preflight checks

- Before replay, OwlAgent checked for the required windows, display settings and permissions and explained how to address missing prerequisites.
- Recordings flagged Chinese text entered through an input method for review before replay. Deleting a disabled workflow also removed its associated records.

### 2026-08-20 · Weekly report dates and recorded actions

- Fixed an extra day in weekly reports. The previous week was calculated from Monday through Sunday.
- Typing an address and pressing Enter could be saved as an action to open a web page. The recorder began capturing common punctuation. Playback stopped reporting skipped actions as successful.
- Task cards updated when work ended. Tabs left open during an upgrade could recover from a loading failure.

### 2026-08-21 · Minimal chat mode and response timer

- Minimal mode used only recent turns for ordinary questions, skipping automatic skill, memory and knowledge retrieval while keeping the selected model and available tools.
- A timer showed the wait for the first part of a reply and stopped when text started arriving.

### 2026-08-22 · Parallel retrieval and data writes

- Memory, knowledge and skill matching began running in parallel. Streaming replies used batched writes to reduce delays before the first text appeared.
- Fixed a risk of overwriting existing data after reading an empty file. The stop script avoided unrelated processes, and logs gained automatic cleanup.
- Split large source files into smaller modules with dedicated automated tests.

### 2026-08-23 · Page refresh and feature navigation

- Storing chat images separately and checking records in batches at startup sped up page refreshes for large histories.
- The command palette, radial menu and feature toggles began using one shared list to keep navigation consistent.

### 2026-08-24 · First replies and connection reuse

- Preloading frequently used data and warming up background services reduced the wait for the first reply. Short explanations, summaries and translations could use a shorter context.
- Attachments, image generation, web access and coding requests kept the full tool set. Repeated requests to the same provider could share a connection.
- Network retry messages showed the attempt number and estimated wait.

### 2026-08-25 · Batch imports and reopening the app

- Chats, knowledge bases, skills and the video editor gained parallel file imports. One failed file no longer stopped the others.
- Launching the app reused a healthy backend and prevented multiple supervisors from starting duplicate services. Large history checks moved to background batches.
- Fixed connection reuse for model requests through a proxy. Empty messages stopped counting as confirmation for sensitive actions.

### 2026-08-26 · Initial page load

- Smaller icons and logo images reduced the amount of data transferred on the first page load.
- Startup prioritized access to the interface, moved slower initialization work to the background and loaded page resources in parallel.

### 2026-08-27 · Reusable slide backgrounds and channel progress

- Each slide background was saved as soon as it was generated. Interrupted jobs could reuse images matched to slide content for 24 hours.
- The channel history view in OwlAgent displayed live progress, tool calls and active skills while outgoing messages kept the answer concise.
- Simplified startup, added logs for individual steps and enabled automatic recovery after service failures.

### 2026-08-28 · Channel conversations and the task workspace

- The channel conversation view gained stop, queue, regenerate, edit and resend controls, plus dictation and automatic read-aloud.
- Web chat accepted images, documents, audio and video with text extraction and transcription. The image viewer gained paging, full-resolution views and batch downloads.
- The task workspace showed stages, tools, elapsed time and output downloads. Users could explain negative feedback, and disconnected sessions could reconnect automatically.

### 2026-08-29 · Message attachments and scheduled delivery

- Messaging integrations expanded support for images, files, videos, mixed media and quoted replies. File contents could determine the format when a filename was missing.
- Scheduled tasks could send results proactively, with retries for failed image and file deliveries. An explicit stop message could interrupt a long task.
- Improved session isolation for multiple users, large image compression and portrait photo orientation. Added access to document export, skill selection and image editing.

### 2026-08-30 · Batch image generation and storage cleanup

- When dimensions were unspecified, image proportions followed the intended use. User styles took priority, and design preferences could carry over within a chat or be cleared.
- Batch image jobs could resume after an interruption, display progress and an estimated time remaining, and offer a single archive for download. The model panel flagged expired authorization.
- The project view grouped assets and usage by project. Duplicate images shared storage. Deleting a chat cleared related working files, and the app removed expired attachments periodically.

### 2026-08-31 · Matching images to messages and retrying delivery

- Messaging channels could pair images with instructions sent separately. Supported channels gained interactive choices, feedback and voice messages.
- Failed scheduled deliveries were queued for retry with duplicate checks. Fixed missing attachments in some retried messages.
- Improved recognition of short confirmations and image requests. When downloading a completed image failed, the app retried the download to avoid regenerating it.
- Restored missing preset roles in that release’s installers and upgrade packages. Slide layout changes checked whether the existing content would fit.

## 2026-09

[Back to top](#owlagent-changelog) · [中文](CHANGELOG.md#2026-09) · [Releases this month](#september-releases)

### 2026-09-01 · Editing existing images and reading scans

- Users could edit images on the web and in chat apps. An upload took priority, and a request without an attachment could reuse the last generated image.
- Design requests routed to quick chat switched back to the full tool set when needed. Image prompts kept text beyond the previous 1,000-character limit.
- Vision models could transcribe scanned PDFs page by page. Fixed a coding check that sometimes blocked research tasks.
- Added network settings, separate retries for downloading finished media and a dependency check during packaging.

### 2026-09-02 · Connection status and quick reconnect

- The connection panel showed live transfer rates and total traffic. Users could test connectivity and reconnect with saved settings.
- Improved system proxy switching and restoration. Browsers could reconnect after the background service restarted.

### 2026-09-03 · Length checks, data transfers and usage reports

- The app checked drafts against the requested minimum length, continued writing when possible and reported any shortfall. New workflows produced meeting minutes from recordings and tables from lists.
- Users could group accounts by customer and transfer conversations, files and tasks without overwriting existing data. Monthly costs could be reviewed by customer, account or model.
- Chat integrations acknowledged attachments and filtered duplicate requests sent in quick succession.
- Added connection and credential checks. If startup took too long, users could keep waiting, restart or get help.
- Corrected an earlier entry about scheduled news and weather updates. The feature was still unfinished at the time.

### 2026-09-04 · Account and data checks for transfers

- Transfer archives excluded password data. New accounts received fresh passwords during import.
- Imports checked account names and ownership, rejected archives with invalid accounts and excluded unrelated customer data.

### 2026-09-05 · Saving work at shutdown and sharing a server

- The app let active jobs finish and saved conversations during shutdown. Launching it again reopened the existing interface, which offered to restart an unresponsive service.
- The app retried writes to temporarily locked files and warned when disk space ran low.
- Shared servers limited file access by account. Imports verified folder ownership and skipped name conflicts. Administrators could restrict which external tools could run.
- Fixed a proxy issue that classified public sites as internal addresses and blocked searches and downloads.

### 2026-09-06 · Document layout and formula preservation

- Document reformatting retained text in boxes and form controls, along with images and links. When a formula could not be transferred reliably, the cell kept its current value.
- Added weekly summaries of work, costs and outstanding tasks. Fixed automated checks that missed issues or raised false alarms.

### 2026-09-07 · Startup hangs and connection defaults

- Startup checked recent activity to identify a running instance, preventing a hang when the system reused a process ID.
- Saved network connections stayed off by default and could be enabled in settings.

### 2026-09-08 · Cache support after network errors

- A temporary network error no longer disabled model caching permanently, reducing avoidable costs in later conversations.
- Fixed two faulty validation checks to reduce false alarms.

### 2026-09-09 · Manual review for inconclusive checks

- Automated checks flagged cases they could not assess and requested an explanation for review.
- Independent review and testing on a target machine were still pending that day.

### 2026-09-10 · Restore testing and long conversation loading

- An automated test restored a scheduled backup in a clean environment, started the app and compared the recovered conversations.
- After an unexpected exit, the next launch pointed users to the logs. Long conversations loaded visible messages first and fetched the rest in the background.
- Expanded regression checks for credential expiry reminders, chat continuity, editor autosave and interface styles.

### 2026-09-11 · Backup retention per installation

- Fixed a bug that could delete backups from another installation in a shared folder. Cleanup used installation IDs and preserved older formats and renamed backups.
- Tests wrote to separate temporary folders and checked for unexpected changes to the regular backup folder.
- Upgrades stopped only processes from the selected installation and preserved custom ports and downloaded speech models. Packages also included missing background service files and subtitle fonts.

### 2026-09-12 · Media relocation and editing status

- Media and backups were moved to separate storage locations. Links to media in existing conversations were checked after the move.
- Fixed stuttering when looping long clips. Undoing batch voiceovers showed where intermediate files were kept, and timeline edits during export triggered a notice about which version was being rendered.
- Corrected inaccurate delivery reports in chat apps and improved reconnection and process cleanup for stalled jobs.

### 2026-09-13 · Screen sizes and retesting under load

- Checked panel layouts at phone, tablet and desktop widths and verified the relocated media and backups.
- Fixed premature reporting in tests and reduced startup overhead for workflow lists. Browser tests that timed out under load were rerun in isolation with results recorded.
- After two immediate crashes, the supervisor stopped restarting the service and provided diagnostic details and manual startup instructions.

### 2026-09-15 · Continuing long tasks and waking from sleep

- Long drafts could resume after reaching a model’s context limit. Waking the computer from sleep no longer triggered an unnecessary service restart.
- Fixed cases where memory missed corrections or later imports interfered with existing knowledge searches.
- Confirmation cards guarded against accidental approval with Enter. Logs omitted access tokens.

### 2026-09-16 · Scheduled tasks, storage and upgrade rollback

- Scheduled jobs could save material to the knowledge base and show plans and progress in run history. Group chats gained skills, and workspaces were isolated by user.
- The app stored chats by conversation and knowledge bases by workspace. Migration verified the data before switching over, and subsequent edits wrote only the affected parts.
- Reduced initial page downloads and reserved capacity for interactive tasks while video processing and bulk organization ran in a queue.
- Backups gained optional passphrase protection. Restores set existing data aside. Upgrades checked files and versions, backed up the app and rolled back on failure.
- The server applied separate login limits by source and picked up certificate changes without restarting.

### 2026-09-17 · Renaming chats, retrying messages and exporting tables

- Fixed a bug that erased server history when an unopened chat was renamed or pinned. Automatic recovery required a complete copy in the original browser cache.
- Retries retained choice cards, minimal mode and manually selected skills. Refreshing no longer duplicated command results, and long chats rendered more smoothly.
- Excel export gained support for tables with multiple columns. Fixed accidental submission during Chinese text composition and problems copying text and images from connected chat apps.

### 2026-09-18 · Cloud images, group attachments and connection alerts

- Cloud image access renewed with the session. Users could view their own images from connected chat apps and sign out.
- Group chats could attach generated documents and images. Files were stored separately for each user and room. Long group names and buttons fit better on mobile.
- Deployed local models appeared in the model list. Connected chat apps could stop organization tasks, and API replies reflected which items could actually be saved.
- Simple questions used quick replies and switched to full mode when tools were needed. Prolonged disconnections triggered alerts that cleared on reconnection.

### 2026-09-19 · Backup options, transparent images and channel status

- Automatic backups switched off for new installations and upgrades still using default settings. Explicit preferences were preserved. Users could confirm deletion of older backups or retain only the latest verified copy.
- Backups excluded duplicate media left over from migration. Compression moved to the background and the browser showed download progress.
- The app requested transparent PNGs directly and disclosed any local background removal. Newly created images could be edited immediately and retained transparency when watermarked.
- The channel panel showed when a disconnection began. The update reduced repeated disconnects, grouped recurring log messages, capped startup logs and cut disk reads for workflow lists.

### 2026-09-20 · Centralized alerts and log navigation

- System alerts moved into the run log with an unread indicator in the top bar. Acknowledged alerts stayed on record and could reappear if conditions worsened.
- A date picker and arrows let users jump between days with log entries. Fixed clipped date controls and overlapping text on mobile.
- Disconnected channels gained a network check. The Windows desktop app showed a one-time reminder if automatic startup was disabled.
- Models with unknown context limits could receive more reference material. Explicit limits took priority, and longer tasks could use more of the available quota.

### 2026-09-21 · Memory scope, knowledge search and account renaming

- Memories gained long-term, topic-specific and time-limited settings. Users could change the scope, restore expired or archived items and merge similar entries.
- Hybrid retrieval and automatic capture of conversation highlights became the defaults. Relevance checks limited unrelated memories in later chats.
- Tasks could search the knowledge base and open full documents while running. Retrieval combined passages and used titles, model numbers and the previous question to interpret brief follow-ups.
- Account renaming previewed the affected data and took a snapshot before moving conversations, skills, scheduled jobs and other linked records.
- Skills could link to workflows and reference files. The app tracked feedback and suggested skills for recurring tasks. Reusing cached prompts and skill data reduced delays.

### 2026-09-22 · Model connection reuse and in-app updates

- Conversations could reuse provider connections. Local workers stayed available longer between requests, and a shared background worker avoided duplicate embedding model loads.
- Some account integrations refreshed provider model lists automatically. Connection failures, timeouts and invalid credentials received distinct messages.
- Settings gained update checks and downloads matched to the deployment type. Users could install the web app on a home screen or desktop.
- Skill pages loaded on demand. The automation interface and engine were split into smaller modules, and web and document processing dependencies were updated.

### 2026-09-23 · Reference images, file search and tool previews

- Fixed cases where images disappeared from model input after tool calls. Image generation accepted selected references, and saving conversations avoided duplicate uploads.
- Users could choose between workflows with the same name. Each account had its own list with pagination and sorting by recent use.
- File searches and imports skipped backups, deleted items and task records by default. Knowledge retrieval reduced duplicate excerpts and prioritized body text.
- Some paid tools gained dry runs to check parameters, model capabilities and required inputs before a call. Web results identified sign-in and verification pages.
- Generated PDFs gained searchable, copyable text. Long slide content flowed onto additional PDF pages, and spreadsheet reads preserved percentage formatting.
- Engine tests could run in parallel by module. Fixed state leaks between tests and reduced initial page requests and routine prompt content.

### 2026-09-24 · Long documents and output verification

- Long files were paginated to fit the model, with a clear place to resume. Web pages, knowledge entries and transcripts included directions to the remaining content.
- Task cards waited for verification to finish before showing a pass and listed the files checked. Dry runs were marked as unbilled, and skill badges distinguished full text from names alone.
- Users could read the end of a log and filter files by modification time and search pattern. Shutdown generated fewer false alarms, and rapid chat saves were combined for upload.
- The assistant had read-only access to the local administration interface in the built-in browser. Sending data externally, publishing code and changing system settings required confirmation.
- Packages, development and tests moved to Python 3.14.7. The update corrected built-in skill references while preserving user edits and limited chat fallbacks to models that supported conversation.

### 2026-09-25 · Cross-device history, retrieval and cost confirmation

- After a device change or server interruption, the app checked for the full current conversation and paused sending if it could not retrieve it, protecting newer messages.
- Knowledge search could jump to sections in long documents and group passages by source. Short follow-up questions in chat apps used the previous context.
- The interface showed which models generated images and videos or read images, and explained substitutions. Previews and actual runs shared capability checks. Paid actions still required confirmation after an automatic selection.
- Web retrieval preserved table rows, grouped reposts and prioritized original sources. External content was marked as reference material. Sensitive memories were retrieved as needed, with scope labels shown in citations.
- Added plain text and tabular data exports and spreadsheet edits by column letter. Final checks improved, and unintended internal model text was removed from documents.
- Fixed a chat connection failure caused by compressed connection data. Session logs showed time to first output and the slowest tool.

### 2026-09-26 · File delivery, spreadsheet rows and workflow checks

- Fixed a bug that dropped file content when a chat service redirected an upload. Errors identified the failed step. Some integrations added retries or sent unsupported files as ZIP archives.
- Legacy Excel files could be read with original row numbers, dates and percentages. Inserted columns aligned with headers and merged cells. Bordered PDF tables retained their rows and columns.
- File saves honored the requested folder and reported the actual location. Search skipped dependencies and caches by default and showed surrounding lines. Folders could be sorted by date or size.
- Workflows stopped reporting success without valid checks. Subtask plans were kept separate from the main chat, and terminal cards highlighted failed commands and their causes.
- Saving a skill under the same name updated it and kept a version for rollback. Memory extraction used visible dialogue only, and replies masked sensitive numbers.
- Video requests showed the actual duration when a model imposed limits. Fixed voice labels, first response timing and task progress displays.

### 2026-09-27 · Diagnostics, bundled Python and file handling

- Scripts defaulted to the bundled Python. Additional packages stayed separate from app dependencies. Chinese command output and missing-package messages were improved.
- Administrators could view the version, recent changes, errors and timings. Scheduled tasks, choice cards, multi-model consultations and background removal gained dry runs.
- The app redacted more sensitive data in logs and crash reports and flagged hidden web text. Paid actions, sending data externally and changing system settings still required confirmation after a selection timer expired.
- Cloud chat integrations used the service address assigned to each account, tried an alternate connection for failed uploads and explained delivery failures.
- The app detected file formats and fixed missing text on image-heavy PDF pages, misaligned spreadsheet columns and duplicate titles. Users could locate and undo document edits. Files saved in workspace subfolders no longer left extra copies in the root folder.
- Web workflows waited for the page to settle, passed its text to the next step and showed matches in verification results. File searches reused extracted text. Knowledge searches could target specific sections and match combinations of terms more accurately.
- Reduced duplicate skill loading and flagged unavailable tools referenced by skills. Subtasks followed explicit output format requests, and model changes included an explanation.

### 2026-09-28 · Knowledge revisions, file choices and targeted edits

- After confirmation, a revised knowledge entry could supersede an older one. The original stayed available and the revision took priority. Saves returned entry IDs, and keyword-only searches were identified.
- When filenames matched, the app identified the copy used. Editing a file in a subfolder prompted for a full location if multiple candidates existed.
- Edits could target a particular slide, text box, paragraph or table cell. Presentation previews listed the number of background images and the model. 3D tasks accepted local images.
- Search distinguished blocked requests from empty results, and saved web pages could be refreshed. Workflow verification used actual page content. Suspicious instructions on web pages were flagged.
- Parallel subtasks were limited to research tools for reading files and searching the knowledge base and web. Diagnostics separated alerts, errors and timings from before and after startup.
- Workflow drafts with matching names could be updated and rolled back. Renamed or moved images reused results from the same vision model, and PDF recognition covered pages with only a small image.

### 2026-09-30 · Batch images, TIFF and revised sources

- Fixed a bug that treated version numbers as image counts. Batch background removal reported empty input folders and skipped creating empty output directories.
- Image recognition and batch background removal gained TIFF support. Known text-only models were skipped in favor of a vision-capable fallback.
- Searches matching superseded wording included text from the revision. Built-in entries with matching titles gained source labels, and spreadsheet column previews included the last row and total row count.
- At the time, presentations included generated backgrounds by default, which could incur charges. Users could request a simple layout or check the image count in a dry run.

## 2026-10

[Back to top](#owlagent-changelog) · [中文](CHANGELOG.md#2026-10) · [Releases this month](#october-releases)

### 2026-10-01 · Faster repeat searches in Word files and PDFs

- Folder searches began saving text extracted from Word files and PDFs to disk for reuse across sessions and app updates.
- When a document changed, the app extracted text again only from that file and reused cached text for the rest.

### 2026-10-17 · Workspace document styles and quick model switching

- Each workspace gained its own fonts, spacing, margins, heading colors, table of contents and writing preferences. Turning off custom formatting restored the default layout.
- Added separate controls for covers, backgrounds, headers and footers. Fixed documents opening in Word’s compatibility mode and excessive spacing in table of contents entries.
- At the time, an optional setting used a local LibreOffice installation to fill in the table of contents only when it could verify every chapter’s page number.
- The message box gained a searchable model picker and a reasoning effort control. If a provider rejected a reasoning parameter, the app displayed one notice and retried without it.

### 2026-10-18 · Storage cleanup and memory management

- The cleanup panel moved scans to the background and listed expired files separately from read-only entries such as snapshots and browser data. It showed how many files remained after each batch of up to 5,000 and asked before continuing.
- The vector search worker released memory after 30 minutes of inactivity and restarted on demand. Health checks showed the status of both the worker and the model.
- Low-space warnings expanded to cover separate media drives. The PDF reader checked file size before loading and explained how to proceed if the file exceeded the limit.
- Request IDs helped trace calls across messaging channels and the API. Cleanup logs recorded the operator, the criteria used and the number of files removed.

### 2026-10-19 · Search ranking, answer sources and task history

- The command palette prioritized title matches. Collapsed model lists kept the active model visible and still allowed searches across all entries. The skills catalog loaded on demand.
- Cleanup scans ran in advance. The panel reported scan duration and the age of cached results and offered a retry button. Remote clients could receive compressed API responses.
- Source counts covered only material retrieved for the current reply. Long-term memories appeared separately. Knowledge base messages distinguished missing search permissions from expired or invalid ones.
- Saving each question with its answer fixed a problem that could leave only the answer in history. Unfinished steps were flagged for review when a reply ended.
- An optional log linked interrupted tasks and repeated attempts to the original chats. Coding tasks could consult relevant entries, and users could delete individual entries or clear the log.

### 2026-10-21 · Resuming interrupted tasks and diagnosing failures

- Plans with unfinished steps could continue for up to three more rounds in the background. Messaging channels could run one extra round and combine text, files and other results from both rounds.
- The engine could resume from its plan after a crash or prolonged stall. Temporary connection failures triggered one retry, while permission errors were reported immediately.
- Reopening a recently interrupted chat could resume work without disturbing an active draft. Longer waits revealed a shortcut to change models beside the timer.
- Startup notices identified interrupted tasks. Periodic snapshots tracked memory and jobs, and diagnostic reports summarized exits and recovery attempts.

### 2026-10-22 · Presentation themes, layouts and checks

- A new presentation tab offered light and dark themes, separate logos, a cover preview and controls for credits, footers and closing slides.
- The generator used documents, text and images from the chat. It selected tables, timelines, cards or columns to suit each slide and varied repetitive layouts.
- The generator removed placeholders and duplicate numbering, then checked for blank slides, consecutive duplicate titles and excessive section dividers. The summary listed slide count, theme and layouts.
- The app fell back to its standard renderer if the bundled slide generator was unavailable.

### 2026-10-23 · Knowledge retrieval in long tasks and accurate slide counts

- Fixed incorrect 403 responses during knowledge searches. Multi-round tasks and subagents could continue searching while their permission remained valid.
- The generator counted slides in the finished file. This fixed repeated retries when a complete deck was incorrectly reported as having zero slides.
- Estimates included section dividers when adding slides. Once a deck exceeded its target, the generator stopped requesting more slides.

### 2026-10-24 · Downloads, chat history and task recovery

- Files generated in chat or on a cloud server became available for direct download. Delivery checks listed the files that were ready and explained any failures.
- Stable message IDs prevented duplicate saves, missing follow-up questions and split reply cards. Messages intentionally sent more than once were kept.
- Empty replies and connection timeouts ended the wait with an explanation. Long tasks could keep running while progress arrived. Stopped tasks stayed stopped, and late results left new drafts intact.
- Document settings remembered when a background had been removed. Fixed cover and header logo replacement and separated Word text colors from decorative colors.
- Recovery and cleanup checked the saved conversation before clearing job records. Schedulers retained uncertain outcomes to avoid rerunning a task. Corrupt data was preserved and reported.
- File and media operations began using the same workspace permission checks. Video inspection reports were saved separately to protect source files.
- Tested compatibility with Node.js 22.19.0 and Python versions 3.10 and 3.11. Fixed directory copying and timeout handling on Windows.

### 2026-10-26 · Document conversion, page numbering and layout checks

- The desktop, cloud and upgrade packages at the time bundled LibreOffice and Poppler. Word documents could use a PDF conversion to verify table of contents page numbers. PDF reading also gained a fallback.
- Read-only checks of existing Word and PowerPoint files flagged potentially blank pages and pages with isolated lines, small type or low-contrast text.
- For decks well over the slide target, the generator combined short sections while keeping the text and images. Improved logo colors and separated Word cover and header logos.
- Messaging channels, scheduled tasks and compatible APIs used the same document, presentation and writing preferences as chats for each role.
- Completed replies and file cards could be restored after a restart. Reconnecting no longer duplicated the file change summary, and each actual edit and backup was retained.

### 2026-10-27 · PowerPoint compatibility and automated tests

- Fixed duplicate paragraph settings that prevented PowerPoint 2021 from opening some presentations. Text, styles, images and slide counts were preserved.
- New configurations enabled automatic page numbering in the table of contents. Existing opt-out settings were preserved.
- Windows browser tests waited for earlier processes to exit. Recording tests waited for initialization, and tests using system-wide mouse and keyboard input ran one at a time.
- Added isolated startup tests to check how MCP permissions mapped to accounts, roles and workspaces, including unknown workspaces.

## 2026-11

[Back to top](#owlagent-changelog) · [中文](CHANGELOG.md#2026-11) · [Releases this month](#november-releases)

### 2026-11-02 · ZeroToken model groups and poster generation

- ZeroToken gained separate configurations for Claude, OpenAI and Chinese models. Each group listed only models available to its key, with consistent names in model settings, chat and expert mode.
- Corrected the grouping of several OpenAI models and selected the default chat model from those actually available.
- Poster generation followed the user’s description and left room in the upper left for a logo. The app then added the supplied logo and QR code.

### 2026-11-07 · Video formats, rendering and large file delivery

- Each role gained settings for aspect ratio, frame rate, container, quality, logo and subtitles. Mismatched footage kept a sharp foreground over a blurred background. Matching logos appeared only once.
- Compatible videos could be remuxed without re-encoding. The result identified whether the video was rendered from source material or the user chose to reuse a reference video.
- Chinese and English short-video templates checked whether narration fit within 15 seconds and preserved the full final line if it ran longer.
- Large videos streamed from the workspace with their original filenames. If a requested file had no download card, the app retried delivery once and reported any remaining failure.

### 2026-11-21 · 3D animation previews and supporting materials

- A new 3D workflow allowed users to build scenes, check previews, render video and add subtitles and narration in chat. Users could choose to approve the preview before the final render.
- Drawings, still renders, models, animations, specifications and presentations could be generated individually or delivered together.
- Settings showed whether the component was installed and let users choose a subtitle language and preview the logo and credits. Changing a logo could reuse previously rendered video frames.
- Retrying a step ran it again so earlier results no longer masked changes. Outputs and logs were stored per account, and scene scripts required appropriate command permissions.

### 2026-11-24 · Code review, chat branches and optional 3D tools

- The message box gained slash commands and project file references. Pressing Up in an empty box recalled the previous prompt. A right-click menu let users branch a chat with all messages up to the selected one.
- The diff viewer showed line counts and let users expand hidden sections, switch between files and restore individual files. The task panel listed file edits, commands and output for each turn.
- Edits preserved encoding and line endings. Multiple changes were applied together or rolled back together. Long tasks retained their current step and edit history after context compression.
- Fixed chats showing content from another conversation, project panel loading failures and high memory use in large diffs. Users could configure models from international providers using provider-issued API keys.
- The 3D renderer became a separate optional installation. App upgrades kept installed components, and the app displayed setup instructions when the renderer was missing.

## 2026-12

[Back to top](#owlagent-changelog) · [中文](CHANGELOG.md#2026-12) · [Releases this month](#december-prereleases)

### 2026-12-12 · Reading settings, task files and plug-ins

- Added 16 px and 18 px text sizes and improved contrast for buttons and the chat toolbar. On narrow screens, the toolbar moved to a separate row above the message field.
- Previews, screenshots and delivery lists showed only the current task’s files. Reports distinguished execution errors from failed checks and missing records. Batch restores required a selection and confirmation.
- Plug-ins became searchable by name or function. MCP checks handled spaces in paths and discarded results if the configuration changed. Remote HTTP and SSE services supported connection tests only.
- Chat, knowledge bases and skills began using the same Word and Excel text extractor. Import errors identified the affected files, failed PDF loads released the task, and changes to the scope of a cleanup required a fresh preview.
- Model search gained combined name, provider and capability filters. Media tools showed options for the selected model. Switching chats canceled pending microphone permission requests.

### 2026-12-16 · Text and buttons in both themes

- Made model testing, comparison and restore buttons legible in the light theme. Increased text contrast on stop, delete and cleanup buttons in the dark theme.
- Standardized colors for saved, failed and expired states. Improved the readability of memory expiration labels, recent activity and copy buttons. Added a test for undefined interface colors.

### 2026-12-21 · R22.2 model selection and chat recovery

- Sending immediately after a model change first saved the provider and model. Failed saves preserved drafts and attachments. A role or model change in another window prompted a fresh confirmation.
- The model picker gained combined search, favorites, recent choices and keyboard navigation. It distinguished providers for identically named models and kept favorites and recents separate by browser, account and role.
- Fixed duplicate replies when sending while history was loading. A refresh resumed the correct reply by job ID. Chats stayed usable when the attachment folder went offline, and sending stopped if the selected file was unavailable.
- Background memory reviews yielded to active chats. Improved Chinese line breaks in slides and PDF text recognition on Windows installations with Chinese characters in the path.

### 2026-12-22 · R23 through R29 model management, 3D animation and chat storage

- R23 made the provider pane resizable by mouse or keyboard. Model selections carried across pages for bulk favorites and ID copying. Bulk removal skipped shared models and models in use.
- R24 separated model capabilities from current assignments and added sorting by version within a family. Long titles could wrap, and menus, attachment names and slide previews fit smaller windows.
- R25 preserved manually added models during import and explained why a model could be unavailable. Fixed media, translation, embedding and 3D jobs that used a different model from the one selected.
- R26 highlighted the model in use for each task and located new assignments after saving. R27 added assignment filters and synchronized saved choices across windows while preserving edits in progress.
- R28 checked the provider before sending and let authorized users see which model or fallback handled each reply. Job IDs kept questions and replies together through queuing, retries and reconnections.
- R29 added independent wheels to supported four- and six-wheel GLB vehicle models. It improved framing across aspect ratios and checked soundtrack duration. Edits used copies, and background rendering rotated between users.
- Removed the automatic 300-chat retention limit and added title and full-text search. Saves, forks and deletions reported success only after the changes reached disk.

### 2026-12-23 · R30 and R31 chat retention, cross-platform installers and video editing

- R30 showed pinned chats and the 60 most recent unpinned chats, with search and resume for older conversations. The history index could be rebuilt from the original files. Deletion checked attachment references across chats and roles.
- R31 improved steering and wheel motion. CPU rendering could resume after a GPU interruption using verified frames. The editor joined up to 12 clips with individual start points, durations and transitions, and could lower music under the original audio.
- Introduced packages for macOS 14 and later on Apple silicon and Intel, and for Linux on x64 and ARM64. Optional components could be installed on demand. Linux gained rollback after a failed upgrade.
- Desktop controls gained support for macOS permissions and Linux X11. Fixed recording of quick keystrokes, double-clicks and swapped mouse buttons on Linux. The supervisor respected manual stops.
- Workflows could resume at the paused substep. Starting the same workflow from the panel, chat or scheduler no longer ran duplicate copies. Finished files survived interruptions, save timeouts were reported, and history masked variables marked as credentials.
- Knowledge base jobs could retry missing batches while preserving manual edits. Fixed missing indexes during bulk writes and reported failures when the disk filled up.

### 2026-12-24 · Themes across platforms, the macOS window and Windows rollback

- Unified settings and appearance across platforms, with an option to follow the system theme. macOS gained a dedicated window, Dock icon and menu bar, including an option to open in a browser.
- macOS and Linux gained platform-specific instructions. Reinstalling the same Linux build preserved the option to return to the previous version.
- Fixed Windows launch failures in installation paths containing parentheses or an ampersand. The launcher explained port conflicts and shutdown progress, and a manual stop suspended automatic startup.
- Windows checked active jobs and disk space before upgrading and prevented concurrent upgrades. Interrupted upgrades preserved the last complete backup for rollback. Older server installations kept their custom ports.
- Fixed missed double-clicks and immediate typing during recording and improved password field detection. One emergency stop halted desktop actions in both chat and workflows. Keyboard focus became visible in high-contrast menus.

### 2026-12-27 · Windows startup, workflow navigation and long chats

- The Windows launcher checked application files and offered recovery steps. The home page opened even with a missing icon. Separate installations used their own recorded ports and checked the process before stopping it.
- Startup progress became available during initialization. Late responses stopped overwriting changes when opening or leaving a subworkflow or closing the editor. Failed loads preserved drafts and undo history.
- Long chats opened with recent messages first and preserved the full history when sending immediately. Long Word documents gained batched layout checks. Updated narrow-window layouts and keyboard shortcuts on Apple devices.

### 2026-12-28 · Startup checks, sign-in recovery and the QA15I updater

- Staged loading of chat and memory modules kept startup status available on slower devices. Users could retry a workspace check after signing in. Accounts without model management permissions could reach the home page.
- For read-only installations on Windows, temporary start pages were separated by port. Repeated stop requests recognized an exited service. Canceling or rolling back an upgrade left matching start and stop scripts.
- Silent launches on Linux and macOS waited for essential services. Version changes checked the active installation and running tasks. Login items were preserved if the owning installation could not be identified.
- Long commands required less repeated parsing while retaining path and permission checks. Fixed lost citations after reply save conflicts. An uncertain workflow save prompted a status check to avoid duplicate submissions.
- QA15I passed the 17 previously skipped Windows engine checks. Three Linux ARM64 checks timed out in the first parallel run. Reruns passed, but timing still varied under load.

### 2026-12-29 · QA16 through QA18 installation, recovery and offline development

- QA16 checked installation type, file contents and backups for both local and server editions on Windows. It offered recovery after an interrupted upgrade and streamlined checks on long commands within the existing time limit.
- Linux checked existing files before retrying an install or uninstalling and preserved unrelated folders. Linux and macOS detected missing or duplicate manifest entries. The macOS window could retry loading after a port change.
- QA17 updated development and deployment tools while retaining the QA16 application. Windows setup could resume after interruptions during dependency installation, compilation or checks. Linux supported reinstalls in directories containing existing data and certificates.
- QA18 detected portable data before rotating backups. Fixed delays during Linux server rollback, a Windows dependency progress indicator stuck at 99%, and clipped folder buttons at high display scaling.
- Both Linux architectures gained offline development packages. Offline setup checked the working directory and lockfiles to avoid interference from parent projects or local Python settings.

### 2026-12-30 · QA19 through QA21 update dates, draft recovery and table reading

- QA19 fixed invalid dates rolling into the next month. Linux and Windows treated the same instant in different time zones as equal and distinguished build times 100 nanoseconds apart. Linux checked dates and manifests before stopping the service.
- QA19 verified cached package sizes and digests. Optional component installers on Linux and macOS could restore the previous directory or finish installation after an interruption, preserving unrecognized files.
- QA20 refreshed update decisions after upgrades, rollbacks, deployment changes and clock adjustments. Windows stopped or recovered when the launcher was in use. Linux verified files, permissions and manifests before recovery and kept backups if records conflicted.
- QA21 attempted to save input when switching chats or closing the page and protected newer drafts in other tabs. Returning to a chat allowed upload retries. Original files were still needed after a refresh or close. Double-clicking Send no longer stopped a new reply.
- Wide tables gained row-by-row reading, arrow-key navigation, copying of a row or the whole table, and Esc to return to the message. Setup could retry the failed step. Downloads refreshed progress after a disconnect and ignored stale version information.
- QA21 still saw timeouts when processes competed for the same virtual CPU core on Linux ARM64. macOS checks used compatibility simulations. This build included no new native Mac image.

### 2026-12-31 · QA22 first public source snapshot

[Release notes and downloads · `pkg-2026.12.31`](https://github.com/232627899-source/owlagent/releases/tag/pkg-2026.12.31)

- Added Simplified Chinese, Traditional Chinese and English at sign-in and in the workspace. Messages and custom names keep their original language.
- Reviewed the configuration of 164 publicly listed ZeroToken models. Access depends on the models returned for the active key.
- Improved startup, upgrades and conversation search. Diagnostics include a summary by default, with logs available by choice.
- Improved long command checks on Linux ARM64. Severe CPU contention in emulation could still cause timeouts. The portable Mac builds passed architecture and script checks. At release they had yet to run on macOS or receive Apple notarization.

## 2027-01

### 2027-01-01 · Long tasks and Traditional Chinese

- Chats keep waiting while model output, tools or delegated tasks are making progress. When a model stops sending data, the app keeps partial results and avoids resubmitting the original command.
- Improved queueing and cancellation for video exports, 3D generation and document conversion.
- Added a Traditional Chinese interface and improved task selection for Traditional Chinese prompts.

### 2027-01-02 · QA24

[QA24 downloads](https://github.com/232627899-source/owlagent/releases/tag/pkg-2027.01.02) · [Installation guide](docs/install.md#english)

- The conversation sidebar groups environment details, outputs, server status and background tasks. Inspect citations, locate generated files and jump from a subtask to its original message.
- Review and remove individual queued requests. Checks on the current conversation prevent stale confirmations from affecting a different job.
- File comparisons explain read-only access. Older entries cannot overwrite newer changes to the same file.
- Files from another site now download without navigating away from the chat. If that site blocks the download, you can copy the link.
- A late scheduled result stays with its original conversation when you switch chats. Local compression tests bind only to the loopback interface.

## Release index

The 54 releases and 7 prereleases before QA22 are listed in publication order, oldest first. Dates use Beijing time (UTC+8). Some builds included changes only through the previous day.

[Back to top](#owlagent-changelog) · [中文](CHANGELOG.md#安装包版本对照) · [Latest · QA24](#2027-01-02--qa24)

### July releases

| Original tag | Published (UTC+8) | Release highlights |
| --- | --- | --- |
| `pkg-2026.07.11` | 2026-07-11 | Provided a desktop build and a Windows server build requiring sign-in. |
| `pkg-2026.07.12` | 2026-07-12 | Aligned message rendering across views, extended web search to scheduled tasks and messaging channels, and enabled playback of scheduled videos in chat. |
| `pkg-2026.07.13` | 2026-07-13 | Fixed the Windows updater closing after folder selection. Both desktop and server editions had full and upgrade packages. |
| `pkg-2026.07.16` | 2026-07-16 | Added multitrack recording, stackable video effects and per-line caption editing. |
| `pkg-2026.07.17` | 2026-07-17 | Fixed false audio warnings and missing media in reopened projects. Added full-screen preview and audio separation. |
| `pkg-2026.07.19` | 2026-07-19 | Added automatic editing of screen recordings, bundled video tools and exports up to 4K. |
| `pkg-2026.07.20` | 2026-07-20 | Added article-to-video generation, background rendering and automatic caption alignment. |
| `pkg-2026.07.21` | 2026-07-21 | Updated portrait recording presets, opening covers, picture-in-picture borders and media management. |
| `pkg-2026.07.22` | 2026-07-22 | Included comment processing and job recovery improvements, a new offline speech engine and broader PDF and image indexing. |
| `pkg-2026.07.23` | 2026-07-23 | Introduced the coding workspace, lightweight video previews and batch voice-overs for captions. Fixed several export inconsistencies. |
| `pkg-2026.07.30` | 2026-07-30 | Added pre-edit backups, side-by-side comparisons, bulk restore and automatic checks. Reduced resource use in long chats. |
| `pkg-2026.07.31` | 2026-07-31 | The coding workspace gained task summaries, three backup generations, line numbers in comparisons and hints for locating text. |

### August releases

| Original tag | Published (UTC+8) | Release highlights |
| --- | --- | --- |
| `pkg-2026.08.02` | 2026-08-02 | The release notes listed project progress, asset reference checks, long job recovery and live translation. |
| `pkg-2026.08.07` | 2026-08-07 | Covered changes through August 6, including resumable work on long documents, translation history export and a protocol adapter for coding tools. |
| `pkg-2026.08.09` | 2026-08-09 | Added parallel knowledge processing and recovery from stalls. The launcher waited for the service before opening the main interface. |
| `pkg-2026.08.11` | 2026-08-11 | Added a local launch screen that switched to the app when the service was ready. |
| `pkg-2026.08.12` | 2026-08-12 | Added in-place editing across document formats, paragraph reformatting and line-based reads for large files. Improved stall detection for scheduled tasks. |
| `pkg-2026.08.15` | 2026-08-15 | Added parallel subtasks, office task progress and output checks. Projects could resume across chats and merge edits from separate workspaces. |
| `pkg-2026.08.16` | 2026-08-16 | Added workflow recording, templates, step-by-step playback, plugin categories and one-click backup and restore. |
| `pkg-2026.08.17` | 2026-08-17 | Added visual workflow editing, web actions and guided choices. Improved targeted document edits and model setup. |
| `pkg-2026.08.18` | 2026-08-18 | Added a workflow calendar, dry runs, version comparisons and approval for fixes. Improved image reading, service health checks and channel reconnection. |
| `pkg-2026.08.20` | 2026-08-21 | Fixed false playback success reports and weekly date ranges. Added preflight checks for replay and startup recovery. |
| `pkg-2026.08.24` | 2026-08-24 | The daily log cutoff was August 23. The release notes also listed knowledge retrieval, citations, recovery and some response time improvements. |
| `pkg-2026.08.25` | 2026-08-25 | Included the August 24 performance updates, backend reuse, a fix for reusing connections through proxies and parallel file imports. |
| `pkg-2026.08.27` | 2026-08-27 | Improved cold starts, channel progress displays and recovery of slide backgrounds after interruptions. |
| `pkg-2026.08.30` | 2026-08-30 | Expanded channel messaging and attachment support. Added default image dimensions, slide background caching and image deduplication. |
| `pkg-2026.08.31` | 2026-08-31 | Fixed missing preset roles and image regeneration after failed downloads. Improved image pairing in messages, duplicate delivery checks and slide layout changes. |

### September releases

| Original tag | Published (UTC+8) | Release highlights |
| --- | --- | --- |
| `pkg-2026.09.01` | 2026-09-01 | Added edits to existing images, page-by-page recognition of scanned PDFs, media download retries, network settings and installation dependency checks. |
| `pkg-2026.09.02` | 2026-09-02 | Added connection tests, traffic statistics and quick reconnect, and fixed system proxy failures after a service restart. |
| `pkg-2026.09.11` | 2026-09-11 | Added daily backups with retention per installation. Upgrades preserved custom ports and local speech models. |
| `pkg-2026.09.14` | 2026-09-14 | Improved media relocation, crash recovery and message resumption after disconnections. Fixed rescheduled tasks that still ran at their old time. |
| `pkg-2026.09.16` | 2026-09-16 | Added incremental saves for chats and knowledge bases, scheduled knowledge imports, optional backup passphrases and automatic upgrade rollback. |
| `pkg-2026.09.18` | 2026-09-18 | Fixed chat loss on rename or pin, with recovery from the original browser cache when available. Added cloud sign-out and group chat file delivery. |
| `pkg-2026.09.19` | 2026-09-20 | Automatic backups defaulted to off, with an option to keep only the latest verified copy. Improved transparent images and disconnection status. |
| `pkg-2026.09.20` | 2026-09-20 | Included changes through September 19. Added transparent backgrounds for existing images, moved backup compression off the main thread and reduced duplicate logs. |
| `pkg-2026.09.21` | 2026-09-21 | Included changes through September 20, moving alerts to the run log and adding date navigation and channel connectivity checks. |
| `pkg-2026.09.22` | 2026-09-23 | Added memory scope and account renaming, reused model connections and refreshed model lists automatically for selected providers. |
| `pkg-2026.09.23` | 2026-09-23 | Added in-app update checks and web app installation, fixed missing images after tool calls and supported reference images and searchable PDFs. |
| `pkg-2026.09.24` | 2026-09-25 | Updated bundled Python to 3.14.7, fixed truncated long documents and clarified verification, dry runs and skill loading. |
| `pkg-2026.09.25` | 2026-09-26 | Fixed conversation overwrites across devices and chat connection errors. Improved long document searches, model fallback notices and paid-action confirmation. |
| `pkg-2026.09.26` | 2026-09-27 | Fixed attachment delivery and false workflow success reports. Added legacy Excel support and improved PDF table recognition and save location notices. |
| `pkg-2026.09.27` | 2026-09-27 | Three builds that day covered cloud file delivery, diagnostics and log redaction. Scripts defaulted to the bundled Python. |
| `pkg-2026.09.28` | 2026-09-28 | Added knowledge revisions, a choice between files with matching names and edits to specific slides. Parallel subtasks were restricted to research. |

### October releases

| Original tag | Published (UTC+8) | Release highlights |
| --- | --- | --- |
| `pkg-2026.10.01` | 2026-10-01 | Included the September 30 changes to TIFF support, image routing and updated knowledge entries, along with document text caching. |
| `pkg-2026.10.17` | 2026-10-18 | Added per-workspace document styles, optional page numbers in the table of contents and quick controls for models and reasoning effort. |
| `pkg-2026.10.18` | 2026-10-19 | The notes described code changes covering file saves, offline deletion, plugin presets, media access checks, batch cleanup and memory release during idle periods. |
| `pkg-2026.10.19` | 2026-10-20 | The release notes for this tag were dated October 22 and described presentation themes, logo previews, automatic layouts and slide checks. |
| `pkg-2026.10.23` | 2026-10-23 | Fixed mid-task knowledge searches and slide counts, kept images that did not fit on table slides and improved layout selection. |
| `pkg-2026.10.24` | 2026-10-26 | Fixed duplicate messages, downloads and document styling. Improved recovery, file permissions and media checks, and set the minimum Node.js version to 22.19.0. |
| `pkg-2026.10.27` | 2026-10-27 | Bundled document conversion and page checks, applied formatting across messaging channels and fixed reply recovery and duplicate change summaries after reconnecting. |
| `pkg-2026.10.28` | 2026-10-28 | Fixed presentations that failed to open in PowerPoint. New configurations enabled automatic page numbering in the table of contents while preserving existing opt-outs. |

### November releases

| Original tag | Published (UTC+8) | Release highlights |
| --- | --- | --- |
| `pkg-2026.11.02` | 2026-11-02 | ZeroToken grouped available models by key. Posters followed the original prompt and left space for a logo. |
| `pkg-2026.11.07` | 2026-11-08 | Added per-role video output settings, clear reporting of fresh renders and reused reference videos, and streaming delivery for large files. |
| `pkg-2026.11.24` | 2026-11-24 | Added chat branches and single-file restore, improved diffs and model setup, and offered the 3D renderer as a separate component. |

### December prereleases

| Original tag | Published (UTC+8) | Release highlights |
| --- | --- | --- |
| `pkg-2026.12.28-qa15i.1` | 2026-12-28 | QA15I revised the Windows updater, fixed startup and shutdown conflicts, and included Linux desktop builds for both architectures and a macOS verification script. |
| `pkg-2026.12.29-qa16.1` | 2026-12-29 | QA16 updated Windows local and server upgrade packages and improved Linux installation retries and long command checks. |
| `devtools-2026.12.29-qa17.1` | 2026-12-29 | QA17 updated development and deployment tools for all three platforms and kept the QA16 application. |
| `updates-2026.12.29-qa18.1` | 2026-12-29 | QA18 fixed rollback delays, protected portable data and added offline Linux development packages. |
| `updates-2026.12.30-qa19.2` | 2026-12-30 | QA19 corrected date and time zone comparisons, verified cached downloads and improved recovery for optional components. |
| `updates-2026.12.30-qa20.2` | 2026-12-30 | QA20 corrected update notices and recovery after interrupted upgrades. It included a tool to rebuild packages from QA19 using incremental changes. |
| `updates-2026.12.30-qa21.1` | 2026-12-30 | QA21 protected drafts, added attachment retries and row-by-row table reading, and improved setup and download recovery. |

[Back to top](#owlagent-changelog)
