import { Badge } from '@/components/ui/badge';
import { Row, StatusDot, UsingHouseholdKey } from '@/forms';
import { KeyRowActions } from '../KeyRowActions';
import {
  isHostConfigured,
  onHouseholdKey,
  searchProviderStatus,
  type SearchProviderItem,
} from './search-provider-words';

export function SearchProviderRow({
  data,
  busy,
  editing,
  onEdit,
  onRemove,
}: {
  data: SearchProviderItem;
  busy: boolean;
  editing: boolean;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const { tone, words, badge } = searchProviderStatus(data);
  const hostConfigured = isHostConfigured(data);
  return (
    <>
      <Row
        label={
          <span className="flex flex-wrap items-center gap-2">
            <StatusDot tone={tone} />
            <span>{data.label}</span>
            {badge && <Badge variant="outline">{badge}</Badge>}
            {hostConfigured && <Badge variant="outline">Host configured</Badge>}
          </span>
        }
        help={
          <>
            {words}
            {data.price && (
              <>
                <br />
                {data.price}
              </>
            )}
          </>
        }
      >
        {!editing && (
          <KeyRowActions
            saved={data.connected}
            busy={busy}
            addLabel="Add key"
            canAdd={data.storage}
            targetLabel={data.label}
            onEdit={onEdit}
            onRemove={onRemove}
          />
        )}
      </Row>
      {onHouseholdKey(data) && !editing && (
        <UsingHouseholdKey
          what={`${data.label} key`}
          disabled={busy || !data.storage}
          onAddOwn={onEdit}
        />
      )}
    </>
  );
}
