import { RedactionSection } from "@frontend/components/settings/RedactionSection";
import { api } from "@frontend/lib/api";
import { Alert, Button, Group, Loader } from "@mantine/core";
import type { RedactionSettings } from "@shared/redaction";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";

export const Route = createFileRoute("/settings/redaction")({
	component: SettingsRedactionPage,
});

function SettingsRedactionPage() {
	const { t } = useTranslation("common");
	const { data, isPending, isError, isFetching, refetch } = useQuery({
		queryKey: ["settings"],
		queryFn: api.getSettings,
	});
	if (!data) {
		if (isPending) return <Loader size="sm" />;
		return (
			<Alert color="red" role="alert">
				<Group justify="space-between">
					{t("operationFailed")}
					<Button loading={isFetching} onClick={() => void refetch()}>
						{t("retry")}
					</Button>
				</Group>
			</Alert>
		);
	}
	const redaction = (data as unknown as { redaction?: Partial<RedactionSettings> }).redaction;
	return <RedactionSection initialSettings={redaction} settingsReady={!isError} />;
}
