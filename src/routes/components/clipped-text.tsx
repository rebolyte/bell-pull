const DETAIL_ID = "text-detail";

export const ClippedText = ({ text }: { text: string }) => (
  <button
    type="button"
    class="clipped-text"
    popovertarget={DETAIL_ID}
    onclick={`document.getElementById("${DETAIL_ID}").textContent = this.textContent`}
  >
    {text}
  </button>
);

export const TextDetail = () => <div id={DETAIL_ID} class="text-detail" popover="auto" />;
