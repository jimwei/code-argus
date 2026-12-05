type WireObject = Record<string, unknown>;
type TerminalStatus = 'completed' | 'incomplete';

/** Classify the terminal event itself, not the status inherited from earlier stream events. */
function getTerminalStatus(event: WireObject): TerminalStatus | undefined {
  if (event.type === 'response.incomplete' || event.type === 'response.failed') return 'incomplete';
  if (event.type !== 'response.completed') return undefined;

  const response = asObject(event.response);
  if (!response) return 'incomplete';
  const { status, incomplete_details, error } = response;
  // A skinny completed event may omit status; contradictory payload evidence still wins.
  return (status == null || status === 'completed') && incomplete_details == null && error == null
    ? 'completed'
    : 'incomplete';
}

type TrackedItem = {
  type?: unknown;
  id?: unknown;
  role?: unknown;
  phase?: unknown;
  /** Only a full, finalized content array establishes the item's exact part count. */
  contentLength?: number;
  omittedFinalizedContent?: boolean;
  parts: Map<number, string | undefined>;
};

function asObject(value: unknown): WireObject | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as WireObject)
    : undefined;
}

function isIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function getFinalizedText({ contentLength, parts }: TrackedItem): string | undefined {
  if (contentLength === 0) return '';
  const ordered = [...parts].sort(([left], [right]) => left - right);
  if (
    ordered.length === 0 ||
    ordered.some(([index, text], position) => index !== position || text === undefined)
  ) {
    return undefined;
  }
  return ordered.map(([, text]) => text).join('');
}

/**
 * Per-request provenance for generateText. Both SDK snapshots and pi-ai text blocks can
 * mix commentary with the answer. pi-ai also folds refusals into text and does not use
 * output_text.done or terminal message content to finalize that text, so use wire events.
 */
export function createOpenAITextProvenance() {
  const items = new Map<number, TrackedItem>();
  const itemsById = new Map<string, TrackedItem>();
  let ambiguous = false;
  let responseId: string | undefined;
  let terminal: TerminalStatus | undefined;
  let terminalText: string | undefined;
  let hasTerminalOutput = false;

  function trackItem(index: unknown): TrackedItem | undefined {
    if (!isIndex(index)) {
      ambiguous = true;
      return undefined;
    }
    let tracked = items.get(index);
    if (!tracked) {
      tracked = { parts: new Map() };
      items.set(index, tracked);
    }
    return tracked;
  }

  function trackMetadata(tracked: TrackedItem, item: WireObject) {
    if (typeof item.id === 'string' && item.id.length > 0) {
      const previous = itemsById.get(item.id);
      if (previous && previous !== tracked) ambiguous = true;
      else itemsById.set(item.id, tracked);
    }
    for (const key of ['type', 'id', 'role', 'phase'] as const) {
      const value = item[key];
      if (value == null) continue;
      if (tracked[key] != null && tracked[key] !== value) ambiguous = true;
      tracked[key] = value;
    }
  }

  function trackPart(tracked: TrackedItem, index: unknown, value: unknown, finalized: boolean) {
    const part = asObject(value);
    if (!isIndex(index) || (part?.type !== 'output_text' && part?.type !== 'reasoning_text')) {
      // This includes refusal, even when pi-ai presents it as ordinary text.
      ambiguous = true;
      return;
    }
    const itemType = part.type === 'reasoning_text' ? 'reasoning' : 'message';
    trackMetadata(tracked, { type: itemType });
    // Reasoning has its own wire parts and cannot contribute answer text.
    if (itemType === 'reasoning') return;

    if (tracked.contentLength !== undefined && index >= tracked.contentLength) {
      ambiguous = true;
      return;
    }
    if (!finalized) {
      if (!tracked.parts.has(index)) tracked.parts.set(index, undefined);
      return;
    }
    const previous = tracked.parts.get(index);
    if (typeof part.text !== 'string' || (previous !== undefined && previous !== part.text)) {
      ambiguous = true;
      return;
    }
    tracked.parts.set(index, part.text);
  }

  function observeItem(index: unknown, value: unknown, finalized: boolean) {
    const item = asObject(value);
    const tracked = trackItem(index);
    if (!tracked || !item) {
      ambiguous = true;
      return;
    }
    // Gateways can omit the type in item.done or terminal output. Require the
    // tracked ID to identify a typeless finalized item, not just its position.
    if (finalized && item.type == null && (typeof item.id !== 'string' || item.id !== tracked.id)) {
      ambiguous = true;
    }
    trackMetadata(tracked, item);
    // Still inspect content (including refusals) when earlier evidence identified the message.
    if (tracked.type !== 'message') return;
    if (
      item.status != null &&
      item.status !== 'completed' &&
      (finalized || item.status !== 'in_progress')
    ) {
      ambiguous = true;
    }
    const { content } = item;
    if (content === undefined) {
      // A skinny item can corroborate identity, not replace missing done text.
      if (finalized) tracked.omittedFinalizedContent = true;
      return;
    }
    if (!Array.isArray(content)) {
      ambiguous = true;
      return;
    }
    if (finalized) {
      if (
        (tracked.contentLength !== undefined && tracked.contentLength !== content.length) ||
        [...tracked.parts.keys()].some((partIndex) => partIndex >= content.length)
      ) {
        ambiguous = true;
        return;
      }
      tracked.contentLength = content.length;
    }
    for (let partIndex = 0; partIndex < content.length; partIndex++) {
      trackPart(tracked, partIndex, content[partIndex], finalized);
    }
  }

  function observe(value: unknown) {
    const event = asObject(value);
    if (!event) return;
    const nextTerminal = getTerminalStatus(event);
    if (terminal) {
      if (nextTerminal) terminal = 'incomplete';
      return;
    }
    if (nextTerminal) terminal = nextTerminal;
    switch (event.type) {
      case 'response.created':
      case 'response.queued':
      case 'response.in_progress':
      case 'response.completed': {
        const response = asObject(event.response);
        const id = response?.id;
        // Skinny gateway events can omit the ID, but an explicit change cannot
        // finalize text collected from a different response.
        if (typeof id === 'string' && id.length > 0) {
          if (responseId === undefined) responseId = id;
          else if (id !== responseId) ambiguous = true;
        }
        const output = response?.output;
        const finalized = event.type === 'response.completed';
        if (Array.isArray(output)) {
          // Missing/empty output is a common skinny response; a nonempty snapshot
          // that drops a streamed message is conflicting evidence instead.
          if (finalized && output.length > 0) {
            hasTerminalOutput = true;
            for (const [index, item] of items) {
              if (item.type === 'message' && index >= output.length) ambiguous = true;
            }
          }
          output.forEach((item, index) => observeItem(index, item, finalized));
        } else if (output != null) {
          ambiguous = true;
        }
        if (terminal === 'completed' && response?.output_text != null) {
          if (typeof response.output_text === 'string') terminalText = response.output_text;
          else ambiguous = true;
        }
        break;
      }
      case 'response.output_item.added':
      case 'response.output_item.done':
        observeItem(event.output_index, event.item, event.type === 'response.output_item.done');
        break;
      case 'response.content_part.added':
      case 'response.content_part.done':
      case 'response.output_text.delta':
      case 'response.output_text.done': {
        // Some compatible gateways omit output_index on additive text deltas.
        // Only a known ID may supply the index; all explicit indices and done frames stay strict.
        const tracked =
          event.type === 'response.output_text.delta' &&
          event.output_index === undefined &&
          typeof event.item_id === 'string'
            ? itemsById.get(event.item_id)
            : trackItem(event.output_index);
        if (!tracked) {
          ambiguous = true;
          break;
        }
        trackMetadata(tracked, { id: event.item_id });
        const isContentPart =
          event.type === 'response.content_part.added' ||
          event.type === 'response.content_part.done';
        trackPart(
          tracked,
          event.content_index ?? 0,
          isContentPart ? event.part : { type: 'output_text', text: event.text },
          event.type === 'response.output_text.done' || event.type === 'response.content_part.done'
        );
        break;
      }
      case 'response.reasoning_text.delta':
      case 'response.reasoning_text.done': {
        const tracked = trackItem(event.output_index);
        if (tracked) trackMetadata(tracked, { type: 'reasoning', id: event.item_id });
        break;
      }
      case 'response.refusal.delta':
      case 'response.refusal.done':
        ambiguous = true;
        break;
    }
  }

  function finalText(): string | undefined {
    if (ambiguous || terminal !== 'completed') return undefined;
    const messages = [];
    for (const [, item] of [...items].sort(([left], [right]) => left - right)) {
      if (item.type === 'reasoning') continue;
      if (item.type !== 'message' || (item.role != null && item.role !== 'assistant'))
        return undefined;
      const text = getFinalizedText(item);
      if (text === undefined && item.omittedFinalizedContent) return undefined;
      messages.push({ item, text });
    }

    // Legacy gateways may supply only a terminal aggregate or a single unphased message.
    if (messages.length === 0) {
      return !hasTerminalOutput && terminalText?.trim() ? terminalText : undefined;
    }
    const phased = messages.some(({ item }) => item.phase != null);
    if (
      phased &&
      messages.some(({ item }) => item.phase !== 'commentary' && item.phase !== 'final_answer')
    ) {
      return undefined;
    }
    const answers = phased
      ? messages.filter(({ item }) => item.phase === 'final_answer')
      : messages;
    if (answers.length !== 1) return undefined;

    const { item, text } = answers[0]!;
    if (
      text === undefined &&
      messages.length === 1 &&
      !hasTerminalOutput &&
      ![...item.parts.values()].some((part) => part !== undefined)
    ) {
      // A legacy aggregate can identify a sole message with no finalized parts.
      return terminalText?.trim() ? terminalText : undefined;
    }

    // An aggregate includes commentary as well as the answer. If supplied, it must
    // agree with every finalized message; an unfinished message makes that unverifiable.
    if (
      terminalText !== undefined &&
      (messages.some(({ text }) => text === undefined) ||
        messages.map(({ text }) => text).join('') !== terminalText)
    ) {
      return undefined;
    }
    return text?.trim() ? text : undefined;
  }

  return { observe, finalText };
}
