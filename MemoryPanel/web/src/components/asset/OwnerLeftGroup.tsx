/**
 * OwnerLeftGroup: what a person who is no active member of the team owns, shown to an admin below a team list.
 * A row holds the name and the old owner. The page passes the actions that its kind of asset has.
 */
import { useTranslation } from 'react-i18next';
import { Button, Card } from 'tea-component';
import { UserBadge } from './UserBadge';

export interface OwnerLeftItem {
  id: string;
  name: string;
  ownerUserId: string;
  /** The display name of the old owner, when Core gives one. */
  ownerName?: string;
  /** False when the detail of the item can not be read, so there is nothing to open. */
  canOpen?: boolean;
}

export function OwnerLeftGroup({
  items,
  onOpen,
  onShare,
  onDelete,
}: {
  items: OwnerLeftItem[];
  onOpen?: (item: OwnerLeftItem) => void;
  onShare?: (item: OwnerLeftItem) => void;
  onDelete: (item: OwnerLeftItem) => void;
}) {
  const { t } = useTranslation();
  if (items.length === 0) return null;
  return (
    <Card>
      <Card.Body title={t('ownerLeft.title')}>
        <ul className="_owner-left m-0 list-none p-0" data-testid="owner-left">
          {items.map((item) => (
            <li key={item.id} className="flex flex-wrap items-center gap-2 py-2">
              <span className="min-w-0 flex-1 basis-40 break-all font-medium">{item.name}</span>
              <UserBadge
                userId={item.ownerUserId}
                name={item.ownerName}
                isCurrentUser={false}
                youText=""
              />
              <span className="ml-auto flex flex-wrap items-center gap-2">
                {onOpen && item.canOpen && (
                  <Button type="weak" onClick={() => onOpen(item)}>
                    {t('ownerLeft.open')}
                  </Button>
                )}
                {onShare && (
                  <Button type="weak" onClick={() => onShare(item)}>
                    {t('ownerLeft.share')}
                  </Button>
                )}
                <Button type="weak" onClick={() => onDelete(item)}>
                  {t('common.delete')}
                </Button>
              </span>
            </li>
          ))}
        </ul>
      </Card.Body>
    </Card>
  );
}
