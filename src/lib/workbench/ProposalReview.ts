import { escape_html } from './workspaces/WorkspaceController.ts'

interface ReviewItem {
  id: string
  label: string
  needsReview?: boolean
}

/** The same review controls for proposals gathered by different workspace services. */
export function render_proposal_review (
  id: string, summary: string, items: ReviewItem[], selected: ReadonlySet<string>
): string {
  return `
    <section class="m2m-wb-card" data-wb-section="${id}" aria-label="Review suggested changes">
      <strong>Review suggested changes</strong>
      <p>${escape_html(summary)}</p>
      <div class="m2m-wb-list">${items.map((item) => `
        <label class="m2m-wb-list-item" data-wb-section="${escape_html(item.id)}">
          <input type="checkbox" data-proposal-item="${escape_html(item.id)}" ${selected.has(item.id) ? 'checked' : ''} />
          ${escape_html(item.label)}${item.needsReview === true ? ' · Review' : ''}
        </label>`).join('')}</div>
      <div class="m2m-wb-row">
        <button type="button" class="m2m-wb-btn" id="${id}-original">Play Original</button>
        <button type="button" class="m2m-wb-btn" id="${id}-preview" ${selected.size > 0 ? '' : 'disabled'}>Preview Selected</button>
        <button type="button" class="m2m-wb-btn primary" id="${id}-apply" ${selected.size > 0 ? '' : 'disabled'}>Apply Selected</button>
        <button type="button" class="m2m-wb-btn" id="${id}-discard">Discard</button>
      </div>
    </section>`
}
