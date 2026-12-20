import type { Message } from "../../../domains/messages/schema.ts";
import { formatTimestamp } from "../../../utils/date.ts";
import type { Page } from "../../../utils/page.ts";
import { Pager } from "../pager.tsx";

type MessagesListProps = {
  messages: Page<Message>;
  timezone: string;
};

export const MessagesList = ({ messages, timezone }: MessagesListProps) => (
  <>
    <table class="data-table">
      <thead>
        <tr>
          <th>Time</th>
          <th>From</th>
          <th>Message</th>
        </tr>
      </thead>
      <tbody>
        {messages.items.map((m) => (
          <tr>
            <td>{formatTimestamp(m.createdAt, timezone)}</td>
            <td>{m.senderName}</td>
            <td class="data-text">{m.message}</td>
          </tr>
        ))}
      </tbody>
    </table>
    <Pager page={messages.page} hasOlder={messages.hasOlder} />
  </>
);
