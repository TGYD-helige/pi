import { ValidationError } from '@amaster.ai/pi-shared';
import { records } from './http.js';
import type { SearchPage } from './search-results.js';

interface Citation {
  url?: string;
  title?: string;
  summary?: string;
  content?: string;
  cited_text?: string;
}

export interface Annotation extends Citation {
  type: string;
  url_citation?: Citation;
  web_search_citation?: Citation;
}

export function citationSources(annotations: Annotation[] = []): SearchPage['results'] {
  return records(annotations).flatMap((annotation) => {
    if (annotation.type !== 'url_citation' && annotation.type !== 'web_search_citation') return [];
    const citation = annotation[annotation.type] ?? annotation;
    return [
      {
        url: citation.url,
        title: citation.title,
        content: citation.summary ?? citation.content ?? citation.cited_text,
      },
    ];
  });
}

export interface ChatResponse {
  choices: Array<{ message: { content: string; annotations?: Annotation[] } }>;
}

export function chatMessage(data: ChatResponse) {
  const message = records(data.choices)[0]?.message;
  if (typeof message?.content !== 'string')
    throw new ValidationError('Chat API returned an invalid message.', 'invalid_response');
  return message;
}

export function chatSearchResponse(data: ChatResponse): SearchPage {
  const message = chatMessage(data);
  return { answer: message.content, results: citationSources(message.annotations) };
}

export function outputText(content: Array<{ type: string; text: string }>): string {
  return records(content)
    .filter((block) => block.type === 'output_text')
    .map((block) => block.text)
    .join('');
}
