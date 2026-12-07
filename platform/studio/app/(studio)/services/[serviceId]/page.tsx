import type { Metadata } from "next";
import { Assistant } from "@/app/(studio)/[projectId]/assistant";
import { ProjectWelcome } from "@/components/assistant-ui/project-welcome";
import { redirect } from "next/navigation";
import { currentWorkspaceConversation, loadAppName } from "@/lib/conversation";
import { serviceHref } from "@/lib/services";

// The tab title is the service's name (Mynt keeps a service as an app record of kind "service").
export async function generateMetadata({ params }: { params: Promise<{ serviceId: string }> }): Promise<Metadata> {
  const { serviceId } = await params;
  const name = await loadAppName(serviceId);
  return { title: name === "App" ? "Service" : name };
}

// A service's builder chat with no build open: the same chat an app has, with the service's id as its app id.
export default async function ServicePage({ params }: { params: Promise<{ serviceId: string }> }) {
  const { serviceId } = await params;
  // Reopening the service resumes its workspace's current conversation, where there is one.
  const current = await currentWorkspaceConversation(serviceId);
  if (current) redirect(serviceHref(serviceId, current));
  return <Assistant kind="service" selectedProjectId={serviceId} selectedConversationId={null} welcome={<ProjectWelcome kind="service" />} />;
}
