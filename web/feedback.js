export function feedbackParagraphs(notes) {
  if (typeof notes === 'string') {
    const text = notes.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1');
    try {
      notes = JSON.parse(text);
    } catch {
      // Older reports can contain plain prose. An incomplete JSON reply has no usable summary.
      notes = /^\{\s*"/.test(text) ? null : text;
    }
  }
  const summary = typeof notes === 'string' ? notes : notes?.summary;
  return typeof summary === 'string' ? summary.trim().split(/\r?\n\s*\r?\n/).filter(Boolean) : [];
}
