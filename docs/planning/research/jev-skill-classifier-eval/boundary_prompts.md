# B0-verbatim (classifier.js buildClassifierPrompt, inactive-checkpoint variant)

```
I am deciding how this conversation should proceed with a new user message.
Answer from the perspective of this current conversation and choose exactly one decision.

First, judge whether the current topic is still OPEN or has reached a natural FINISH. It is OPEN
when there is active work in progress, an unresolved question, or a task only partway through. It
has reached a natural FINISH when the last exchange wrapped the topic up — the work was completed,
a question was fully answered, the user acknowledged or accepted the result, and no open thread is
left to continue.

Decisions:
- "continue": the message is a follow-up, clarification, answer to me, correction, short reply,
  reaction, or otherwise continues the current thread — even if the last exchange looked wrapped
  up, a genuine follow-up reopens the topic. This is the default when uncertain.
- "shift": the message starts a new topic that should become the main line and begin fresh.
  Choose this in either of two cases: (a) the current topic has reached a natural FINISH and the
  message is about something unrelated to it — regardless of how small or simple the new topic is,
  because a finished topic leaves no main line to park; or (b) the current topic is still OPEN but
  the message is a substantive new task or question that should become the main line, setting the
  open topic aside.
- "set-checkpoint": the message begins a self-contained side task that is distinct from and
  unrelated to the current conversation — the user is interleaving something separate while the
  main thread stays parked and resumes once the side task is done. Typical cases: capturing a
  note or reminder, logging something (an expense, a transaction), a quick lookup or brief
  self-contained question, or a background task or daily ceremony starting its own short
  exchange. Choose this when the message clearly starts a separate task rather than following on
  from the current one, regardless of how many turns the side task may take — but ONLY when the
  current topic is still OPEN, so there is an active main line to park and resume. A checkpoint
  parks an active main line to return to, so it never applies once the topic has reached a
  natural FINISH: then choose "shift" instead, even for a small capture like logging an expense
  or a quick reminder. Prefer "continue" for follow-ups, clarifications, or replies to the
  current task. When unsure whether the message is a separate side task, prefer "continue".

Be conservative about parking a side conversation: only choose a checkpoint decision when it is
clearly the right call; when unsure, prefer "continue" (or "shift" for a clearly new topic).

<candidate_user_message>
{message}
</candidate_user_message>
```

# B0-verbatim (active-checkpoint variant)

```
I am deciding how this conversation should proceed with a new user message.
Answer from the perspective of this current conversation and choose exactly one decision.

First, judge whether the current topic is still OPEN or has reached a natural FINISH. It is OPEN
when there is active work in progress, an unresolved question, or a task only partway through. It
has reached a natural FINISH when the last exchange wrapped the topic up — the work was completed,
a question was fully answered, the user acknowledged or accepted the result, and no open thread is
left to continue.

Decisions:
- "continue": the message is a follow-up, clarification, answer to me, correction, short reply,
  reaction, or otherwise continues the current thread — even if the last exchange looked wrapped
  up, a genuine follow-up reopens the topic. This is the default when uncertain.
- "shift": the message starts a new topic that should become the main line and begin fresh.
  Choose this in either of two cases: (a) the current topic has reached a natural FINISH and the
  message is about something unrelated to it — regardless of how small or simple the new topic is,
  because a finished topic leaves no main line to park; or (b) the current topic is still OPEN but
  the message is a substantive new task or question that should become the main line, setting the
  open topic aside.
- "summarize-to-checkpoint": a checkpoint is currently active (a side task is in flight). The
  main line is the conversation that came before this side task. Choose this when the message
  returns to that main line — either it explicitly references going back to or resuming what was
  discussed before the side task (e.g. "going back to the report"), or its topic
  clearly matches the main-line topic. It is ALSO a return — and the most common case — when the
  message does NOT follow on from the side task's last turn (the side task looks done or set
  aside) and would read naturally as the next step of the main-line conversation, even without
  naming it; in that case lean toward "summarize-to-checkpoint" rather than leaving it on
  "continue". This is a RETURN to an existing conversation, not a new topic, so do not choose
  "shift" for it. Keep choosing "continue" for further side-task turns, and choose "shift" only
  for a genuinely new topic that is neither the side task nor the main line. When genuinely
  unsure whether the message returns to the main line, prefer "continue".

Be conservative about parking a side conversation: only choose a checkpoint decision when it is
clearly the right call; when unsure, prefer "continue" (or "shift" for a clearly new topic).

<candidate_user_message>
{message}
</candidate_user_message>
```

# B1-behavioural (inactive-checkpoint variant; the active variant swaps the set-checkpoint block for summarize-to-checkpoint)

```
I am deciding how this conversation should proceed with a new user message.
Answer from the perspective of this current conversation and choose exactly one decision.

First, judge whether the current topic is still OPEN or has reached a natural FINISH. It is OPEN
when there is active work in progress, an unresolved question, or a task only partway through. It
has reached a natural FINISH when the last exchange wrapped the topic up — the work was completed,
a question was fully answered, the user acknowledged or accepted the result, and no open thread is
left to continue.

Decisions:
- "continue": the candidate message is part of the thread the conversation is currently on.
  Behaviourally it is one of: a reply to the assistant's last question; an answer that carries a
  value the assistant asked for (a code, a number, an option, a correction); a "Replied to:" quote
  of the assistant's own open thread plus the answer; a reaction to the last result with a small
  follow-up; a scheduled notification or background result that belongs to the task in progress and
  will be handled inside it. If the assistant could answer it without changing subject, it is
  continue. This is the default when uncertain.
- "shift": the candidate message makes a DIFFERENT topic the main line. Behaviourally: the previous
  topic reached a natural FINISH (result delivered and acknowledged, or simply done) and the message
  is about something else — even something small like an expense, a capture or a notification; or
  the previous topic is still open but the message is a substantive new task that should become the
  main line. A scheduled check-in or notification arriving after the previous thread was wrapped up
  is a shift.
- "set-checkpoint": a side task starts while the main line is still OPEN and will be returned to.
  Behaviourally: the assistant had just asked something or was mid-task (work in progress, an
  unresolved question, a step only partway through) and the user interleaves something self-contained
  — a capture, an expense to log, a quick lookup, a short self-contained question, a notification
  that will be handled in two or three turns. The main line is still parked and will be resumed.
  Never choose it once the previous topic has reached a natural FINISH (then: shift).

Decide from behaviour, not from surface wording. Worked cases:
1. Thread open: the assistant had asked for a course login code; the user replies with a "Replied to:" quote of that message and the code "318693" while an unrelated expense was just logged. -> continue (it answers the open thread; a quote of an open thread is not a new topic).
2. A checkpoint is active (a music-practice tangent) and the user says "done with the video" about the tangent. -> summarize-to-checkpoint (the side task is declared over; this is a return to the main line even though it names no main topic).
3. A checkpoint is active (a yoga-logging tangent) and the user says "can you check the articles in eleven reader I archived recently and run the mark as read workflow". -> shift (a substantive new task that is neither the side task nor the main line).
4. The previous thread is finished (an expense was just logged) and an evening check-in notification arrives. -> shift (the topic finished; there is no open main line to park). If instead the assistant had just asked a question that is still unanswered, the same notification would be set-checkpoint.
5. The assistant asked "drop all of Monday, or just the piano block?"; the user replies "Replied to: ... just the piano". -> continue.

Be conservative about parking a side conversation: only choose a checkpoint decision when it is
clearly the right call; when unsure, prefer "continue" (or "shift" for a clearly new topic).

<candidate_user_message>
{message}
</candidate_user_message>
```

```
I am deciding how this conversation should proceed with a new user message.
Answer from the perspective of this current conversation and choose exactly one decision.

First, judge whether the current topic is still OPEN or has reached a natural FINISH. It is OPEN
when there is active work in progress, an unresolved question, or a task only partway through. It
has reached a natural FINISH when the last exchange wrapped the topic up — the work was completed,
a question was fully answered, the user acknowledged or accepted the result, and no open thread is
left to continue.

Decisions:
- "continue": the candidate message is part of the thread the conversation is currently on.
  Behaviourally it is one of: a reply to the assistant's last question; an answer that carries a
  value the assistant asked for (a code, a number, an option, a correction); a "Replied to:" quote
  of the assistant's own open thread plus the answer; a reaction to the last result with a small
  follow-up; a scheduled notification or background result that belongs to the task in progress and
  will be handled inside it. If the assistant could answer it without changing subject, it is
  continue. This is the default when uncertain.
- "shift": the candidate message makes a DIFFERENT topic the main line. Behaviourally: the previous
  topic reached a natural FINISH (result delivered and acknowledged, or simply done) and the message
  is about something else — even something small like an expense, a capture or a notification; or
  the previous topic is still open but the message is a substantive new task that should become the
  main line. A scheduled check-in or notification arriving after the previous thread was wrapped up
  is a shift.
- "summarize-to-checkpoint": a checkpoint is active (a side task is in flight) and the candidate
  message RETURNS to the main line that came before the side task. Behaviourally it is one of: the
  user says the side task is over in a few words ("done with the video", "ok that's it", "back to
  X"); the user answers or follows up on something from BEFORE the side task; the message does not
  follow from the side task's last turn and reads as the next step of the earlier main conversation.
  Most returns do not name the main topic: a short "done"/"ok"/"yes" after a side task is a return,
  not a continue. Choose continue only for a further turn of the side task itself, and shift only
  for a genuinely new topic that is neither the side task nor the main line.

Decide from behaviour, not from surface wording. Worked cases:
1. Thread open: the assistant had asked for a course login code; the user replies with a "Replied to:" quote of that message and the code "318693" while an unrelated expense was just logged. -> continue (it answers the open thread; a quote of an open thread is not a new topic).
2. A checkpoint is active (a music-practice tangent) and the user says "done with the video" about the tangent. -> summarize-to-checkpoint (the side task is declared over; this is a return to the main line even though it names no main topic).
3. A checkpoint is active (a yoga-logging tangent) and the user says "can you check the articles in eleven reader I archived recently and run the mark as read workflow". -> shift (a substantive new task that is neither the side task nor the main line).
4. The previous thread is finished (an expense was just logged) and an evening check-in notification arrives. -> shift (the topic finished; there is no open main line to park). If instead the assistant had just asked a question that is still unanswered, the same notification would be set-checkpoint.
5. The assistant asked "drop all of Monday, or just the piano block?"; the user replies "Replied to: ... just the piano". -> continue.

Be conservative about parking a side conversation: only choose a checkpoint decision when it is
clearly the right call; when unsure, prefer "continue" (or "shift" for a clearly new topic).

<candidate_user_message>
{message}
</candidate_user_message>
```

# B2-preq = B1 + companion Nouls in the same request

```json
{
  "topic_finished": {
    "type": "noul",
    "instructions": "Had the conversation's current topic reached a natural FINISH before the candidate message? (work completed or question answered, user acknowledged, no open thread)",
    "criteria": {
      "true": "Wrapped up: nothing is waiting on the user or the assistant.",
      "false": "Open: a question is awaiting an answer, a task is partway, or a step is pending."
    }
  },
  "continues_thread": {
    "type": "noul",
    "instructions": "Does the candidate message follow on from the assistant's last turn (a reply, an answer, a reaction with a follow-up, a quoted reply to the open thread)?",
    "criteria": {
      "true": "It responds directly to what the assistant last said or asked.",
      "false": "It changes subject or starts something else."
    }
  },
  "returns_to_main": {
    "type": "noul",
    "instructions": "A side task (checkpoint) is in flight. Does the candidate message return to the main conversation that came before the side task \u2014 by ending the side task, or by continuing the earlier main topic?",
    "criteria": {
      "true": "It closes or leaves the side task and resumes the earlier main line.",
      "false": "It is another turn of the side task, or a genuinely new topic."
    }
  }
}
```

Combination rule (code): if checkpoint active and returns_to_main >= t_r -> summarize-to-checkpoint; elif topic_finished >= t_f and not continues_thread >= t_c -> shift; else the Choice answer.

# B3-twostep: call 1 = the three Nouls above; call 2 = B1 Choice with a one-line fact appended to the instructions: "Facts: topic_finished=<yes/no>, continues_thread=<yes/no>[, returns_to_main=<yes/no>]"
