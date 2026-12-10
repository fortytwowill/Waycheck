import { ActionIcon, Menu } from '@mantine/core';
import { IconAlertTriangle, IconCircleCheck, IconClockPlus, IconDotsVertical, IconPhoneCall, IconTimeline } from '@tabler/icons-react';

/**
 * The per-row actions on the Live Board. The Timeline is for everyone who can
 * read the board; Add time, Resolve Incident and Close Journey only for those who
 * may act. Resolve Incident appears only while an Incident is open on the row.
 */

interface Props {
  readonly travellerName: string;
  readonly canAct: boolean;
  readonly canAcknowledge: boolean;
  readonly canResolveIncident: boolean;
  readonly onTimeline: () => void;
  readonly onAcknowledge: () => void;
  readonly onExtend: () => void;
  readonly onClose: () => void;
  readonly onResolveIncident: () => void;
}

export function JourneyActionsMenu({
  travellerName,
  canAct,
  canAcknowledge,
  canResolveIncident,
  onTimeline,
  onAcknowledge,
  onExtend,
  onClose,
  onResolveIncident,
}: Props) {
  return (
    <Menu position="bottom-end" withinPortal>
      <Menu.Target>
        <ActionIcon variant="subtle" size="sm" aria-label={`Journey actions for ${travellerName}`}>
          <IconDotsVertical size={16} />
        </ActionIcon>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Item leftSection={<IconTimeline size={14} />} onClick={onTimeline}>
          Timeline
        </Menu.Item>
        {canAct && (
          <>
            {canAcknowledge && (
              <Menu.Item leftSection={<IconPhoneCall size={14} />} onClick={onAcknowledge}>
                Acknowledge (I am calling)
              </Menu.Item>
            )}
            {canResolveIncident && (
              <Menu.Item color="red" leftSection={<IconAlertTriangle size={14} />} onClick={onResolveIncident}>
                Resolve Incident
              </Menu.Item>
            )}
            <Menu.Item leftSection={<IconClockPlus size={14} />} onClick={onExtend}>
              Add time
            </Menu.Item>
            <Menu.Item color="red" leftSection={<IconCircleCheck size={14} />} onClick={onClose}>
              Close Journey
            </Menu.Item>
          </>
        )}
      </Menu.Dropdown>
    </Menu>
  );
}
