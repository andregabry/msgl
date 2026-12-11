import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import crypto from "crypto";
import { google } from "googleapis";
import { getGoogleAuthClient } from "./auth";
import { prisma } from "../prisma";
import { logAudit } from "../audit/audit.service";
import { APP_STORAGE_ROOT } from "../backups/backup-download.service";
import { redisConnection } from "../queue/connection";

export interface ChatSyncResult {
  success: boolean;
  totalSpaces: number;
  totalMessages: number;
  totalAttachments: number;
  message: string;
}

export interface ChatSyncProgress {
  email: string;
  percent: number;
  status: "idle" | "listing" | "syncing" | "saving" | "completed" | "error";
  currentSpaceIndex?: number;
  totalSpaces?: number;
  currentSpaceName?: string;
  totalMessages?: number;
  message: string;
  updatedAt: number;
}

const syncProgressStore: Map<string, ChatSyncProgress> =
  (globalThis as any).__chatSyncProgressStore ||
  ((globalThis as any).__chatSyncProgressStore = new Map<string, ChatSyncProgress>());

export async function getChatSyncProgress(email: string): Promise<ChatSyncProgress | null> {
  const norm = email.toLowerCase().trim();

  // Try Redis first (shared across all containers and processes)
  try {
    const raw = await redisConnection.get(`chat:sync:progress:${norm}`);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed) {
        const isRunning = parsed.status === "syncing" || parsed.status === "listing" || parsed.status === "saving";
        if (isRunning && parsed.updatedAt && Date.now() - parsed.updatedAt > 2 * 60 * 1000) {
          parsed.status = "error";
          parsed.message = "Processo interrompido ou sem resposta. Pode clicar para retomar.";
        }
        syncProgressStore.set(norm, parsed);
        return parsed;
      }
    }
  } catch {}

  return syncProgressStore.get(norm) || null;
}

export function resetChatSyncProgress(email: string) {
  const norm = email.toLowerCase().trim();
  const initialRecord: ChatSyncProgress = {
    email: norm,
    percent: 2,
    status: "listing",
    message: "A autenticar e a preparar ligação com o Google Chat...",
    updatedAt: Date.now(),
  };
  syncProgressStore.set(norm, initialRecord);
  try {
    redisConnection.set(`chat:sync:progress:${norm}`, JSON.stringify(initialRecord), "EX", 86400).catch(() => {});
  } catch {}
}

export function setChatSyncProgress(email: string, progress: Partial<ChatSyncProgress>) {
  const norm = email.toLowerCase().trim();
  const existing = syncProgressStore.get(norm) || {
    email: norm,
    percent: 0,
    status: "idle",
    message: "A iniciar...",
    updatedAt: Date.now(),
  };

  // Strictly monotonic: percent NEVER decreases
  const newPercent =
    progress.percent !== undefined
      ? Math.max(existing.percent || 0, Math.min(100, Math.round(progress.percent)))
      : existing.percent;

  const record: ChatSyncProgress = {
    ...existing,
    ...progress,
    percent: newPercent,
    updatedAt: Date.now(),
  };

  syncProgressStore.set(norm, record);

  // Synchronize across containers via Redis
  try {
    redisConnection.set(`chat:sync:progress:${norm}`, JSON.stringify(record), "EX", 86400).catch(() => {});
  } catch {}
}

export class GoogleChatSyncService {
  /**
   * Sync and index all Google Chat spaces and messages for a specific user.
   * Permanently excludes DIRECT_MESSAGE (private 1:1 conversations); keeps only SPACE and GROUP_CHAT.
   */
  public async syncUserChat(targetEmail: string, actorUserId?: string): Promise<ChatSyncResult> {
    const normalizedEmail = targetEmail.toLowerCase().trim();
    console.log(`[GoogleChatSyncService] Iniciando sincronização para: ${normalizedEmail}`);

    try {
      resetChatSyncProgress(normalizedEmail);
      setChatSyncProgress(normalizedEmail, {
        status: "listing",
        percent: 4,
        message: "A autenticar e a consultar espaços no Google Chat API...",
      });

      // 1. Resolve GoogleUser & AppUser upfront
      const googleUser = await prisma.googleUser.findUnique({
        where: { primaryEmail: normalizedEmail },
      });

      // 2. Get or create BackupRequest with explicit googleUserId link
      let backupReq = await prisma.backupRequest.findFirst({
        where: {
          entityEmail: normalizedEmail,
          serviceType: "GOOGLE_CHAT",
        },
        orderBy: { createdAt: "desc" },
      });

      if (!backupReq) {
        backupReq = await prisma.backupRequest.create({
          data: {
            googleUserId: googleUser?.id || null,
            entityEmail: normalizedEmail,
            entityType: "GOOGLE_USER",
            serviceType: "GOOGLE_CHAT",
            format: "ZIP",
            status: "PROCESSING",
            requestedBy: actorUserId || normalizedEmail,
          },
        });
      } else {
        backupReq = await prisma.backupRequest.update({
          where: { id: backupReq.id },
          data: {
            googleUserId: googleUser?.id || backupReq.googleUserId,
            status: "PROCESSING",
          },
        });
      }

      // Cancel any stale duplicate PROCESSING requests for this email to avoid zombie conflicts
      await prisma.backupRequest.updateMany({
        where: {
          entityEmail: normalizedEmail,
          serviceType: "GOOGLE_CHAT",
          id: { not: backupReq.id },
          status: "PROCESSING",
        },
        data: { status: "FAILED" },
      }).catch(() => {});

      await prisma.backupEvent.create({
        data: {
          backupRequestId: backupReq.id,
          toStatus: "PROCESSING",
          message: `A descarregar espaços do Google Chat API para ${normalizedEmail} (mensagens privadas excluídas)...`,
        },
      });

      // 3. Resolve AppUser
      const appUser = await prisma.appUser.findUnique({
        where: { email: normalizedEmail },
      });

      if (googleUser && appUser) {
        await prisma.identityLink.upsert({
          where: {
            googleUserId_appUserId: {
              googleUserId: googleUser.id,
              appUserId: appUser.id,
            },
          },
          create: {
            googleUserId: googleUser.id,
            appUserId: appUser.id,
            linkType: "AUTO_EMAIL",
            confidence: "EXACT",
          },
          update: {},
        });
      }

      // 4. Authenticate with Google Chat API impersonating the user
      const auth = getGoogleAuthClient(normalizedEmail);
      const chat = google.chat({ version: "v1", auth });

      // 5. List all spaces for the user
      const spaces: any[] = [];
      let pageToken: string | undefined = undefined;

      do {
        const res: any = await chat.spaces.list({
          pageSize: 1000,
          pageToken,
        });
        if (res.data.spaces) {
          spaces.push(...res.data.spaces);
        }
        pageToken = res.data.nextPageToken || undefined;
      } while (pageToken);

      // Permanently exclude DIRECT_MESSAGE (1:1 private messages)
      const allowedSpaces = spaces.filter((s) => s.spaceType !== "DIRECT_MESSAGE");

      console.log(
        `[GoogleChatSyncService] ${spaces.length} espaços encontrados para ${normalizedEmail} (${allowedSpaces.length} após excluir DMs privadas)`
      );

      setChatSyncProgress(normalizedEmail, {
        status: "syncing",
        percent: 5,
        totalSpaces: allowedSpaces.length,
        message: `${allowedSpaces.length} espaços encontrados. A iniciar transferência e indexação...`,
      });

      // 6. Setup storage directories
      const userStorageDir = path.join(APP_STORAGE_ROOT, "google_chat", normalizedEmail);
      if (!fs.existsSync(userStorageDir)) {
        fs.mkdirSync(userStorageDir, { recursive: true });
      }

      // 7. Get or create ChatArchive
      let chatArchive = await prisma.chatArchive.findFirst({
        where: { backupRequestId: backupReq.id },
      });

      if (!chatArchive) {
        chatArchive = await prisma.chatArchive.create({
          data: {
            backupRequestId: backupReq.id,
            status: "PROCESSING",
          },
        });
      } else {
        chatArchive = await prisma.chatArchive.update({
          where: { id: chatArchive.id },
          data: { status: "PROCESSING" },
        });
      }

      // 8. Map known Google users for display names
      const allGoogleUsers = await prisma.googleUser.findMany();
      const userMap = new Map<string, { email: string; name: string }>();
      allGoogleUsers.forEach((u) => {
        const entry = { email: u.primaryEmail, name: u.fullName || u.name || u.primaryEmail };
        userMap.set(u.providerId, entry);
        userMap.set(`users/${u.providerId}`, entry);
      });

      let totalMessagesInserted = 0;
      let totalAttachmentsInserted = 0;

      // Helper for clean strings
      const cleanText = (val: any): string => {
        if (typeof val !== "string") return "";
        return val.replace(/\0/g, "");
      };

      // 9. Process each allowed space and messages (never DIRECT_MESSAGE)
      const totalSpacesCount = Math.max(1, allowedSpaces.length);

      for (let i = 0; i < allowedSpaces.length; i++) {
        const s = allowedSpaces[i];
        const providerSpaceId = s.name;
        let displayName = s.displayName;
        let spaceType: "GROUP_CHAT" | "SPACE" = "SPACE";

        if (s.spaceType === "DIRECT_MESSAGE") {
          continue;
        } else if (s.spaceType === "GROUP_CHAT") {
          spaceType = "GROUP_CHAT";
        }

        const spaceStartPercent = 5 + (i / totalSpacesCount) * 90;
        const spaceEndPercent = 5 + ((i + 1) / totalSpacesCount) * 90;

        // Initial progress for this space
        const initialSpaceProgress = Math.min(95, Math.round(spaceStartPercent));
        setChatSyncProgress(normalizedEmail, {
          status: "syncing",
          percent: initialSpaceProgress,
          currentSpaceIndex: i + 1,
          totalSpaces: allowedSpaces.length,
          currentSpaceName: displayName || `Espaço ${i + 1}`,
          totalMessages: totalMessagesInserted,
          message: `Espaço ${i + 1} de ${allowedSpaces.length} (${initialSpaceProgress}%): ${displayName || "Espaço"} - a ler conversas...`,
        });

        // Fetch messages for this space
        const messages: any[] = [];
        let msgPageToken: string | undefined = undefined;

        try {
          do {
            const mRes: any = await chat.spaces.messages.list({
              parent: providerSpaceId,
              pageSize: 1000,
              pageToken: msgPageToken,
              showDeleted: true,
            });
            if (mRes.data.messages) {
              messages.push(...mRes.data.messages);
              if (messages.length >= 1000) {
                setChatSyncProgress(normalizedEmail, {
                  status: "syncing",
                  percent: initialSpaceProgress,
                  currentSpaceIndex: i + 1,
                  totalSpaces: allowedSpaces.length,
                  currentSpaceName: displayName || `Espaço ${i + 1}`,
                  totalMessages: totalMessagesInserted + messages.length,
                  message: `Espaço ${i + 1} de ${allowedSpaces.length} (${initialSpaceProgress}%): ${displayName || "Espaço"} - a descarregar conversas (${messages.length} lidas)...`,
                });
              }
            }
            msgPageToken = mRes.data.nextPageToken || undefined;
          } while (msgPageToken);
        } catch (err: any) {
          console.warn(`[GoogleChatSyncService] Erro ao listar mensagens de ${providerSpaceId}:`, err.message);
        }

        // Resolve display name for groups or spaces if missing
        if (!displayName) {
          if (spaceType === "GROUP_CHAT") {
            displayName = "Grupo de Chat";
          } else {
            displayName = s.name.replace(/^spaces\//, "Espaço ");
          }
        }

        // Upsert ChatSpace
        let chatSpace = await prisma.chatSpace.findFirst({
          where: { providerSpaceId },
        });

        if (!chatSpace) {
          chatSpace = await prisma.chatSpace.create({
            data: {
              chatArchiveId: chatArchive.id,
              providerSpaceId,
              displayName,
              spaceType,
              rawMetadata: s,
            },
          });
        } else {
          chatSpace = await prisma.chatSpace.update({
            where: { id: chatSpace.id },
            data: {
              chatArchiveId: chatArchive.id,
              displayName,
              spaceType,
              rawMetadata: s,
            },
          });
        }

        // Fast-grant access to all existing messages in this space to appUser in 1 query
        if (appUser) {
          await prisma.$executeRaw`
            INSERT INTO chat_user_access (id, chat_message_id, app_user_id, granted_via, created_at)
            SELECT gen_random_uuid(), cm.id, ${appUser.id}::uuid, 'PARTICIPANT', NOW()
            FROM chat_messages cm
            WHERE cm.chat_space_id = ${chatSpace.id}::uuid
            ON CONFLICT (chat_message_id, app_user_id) DO NOTHING
          `.catch(() => {});
        }

        if (messages.length === 0) {
          const spaceDonePercent = Math.min(95, Math.round(spaceEndPercent));
          setChatSyncProgress(normalizedEmail, {
            status: "syncing",
            percent: spaceDonePercent,
            currentSpaceIndex: i + 1,
            totalSpaces: allowedSpaces.length,
            currentSpaceName: displayName || `Espaço ${i + 1}`,
            totalMessages: totalMessagesInserted,
            message: `Espaço ${i + 1} de ${allowedSpaces.length} (${spaceDonePercent}%): ${displayName || "Espaço"} (0 mensagens)...`,
          });
        } else {
          const existingMessages = await prisma.chatMessage.findMany({
            where: { chatSpaceId: chatSpace.id },
            select: { sourceHash: true },
          });
          const existingHashes = new Set(existingMessages.map((m) => m.sourceHash));

          const BATCH_SIZE = 250;
          let batchMessages: any[] = [];
          let batchAttachments: any[] = [];
          let batchUserAccess: any[] = [];

          for (let mIdx = 0; mIdx < messages.length; mIdx++) {
            const m = messages[mIdx];
            const sourceHash = crypto
              .createHash("sha256")
              .update(`${providerSpaceId}_${m.name}`)
              .digest("hex");

            if (existingHashes.has(sourceHash)) {
              totalMessagesInserted++;
            } else {
              const messageId = crypto.randomUUID();
              const senderId = m.sender?.name || null;
              let senderEmail: string | null = null;
              if (senderId && userMap.has(senderId)) {
                senderEmail = userMap.get(senderId)!.email;
              }
              const senderName =
                m.sender?.displayName ||
                (senderId && userMap.has(senderId) ? userMap.get(senderId)!.name : "Utilizador Google");
              const sentAt = m.createTime ? new Date(m.createTime) : new Date();

              batchMessages.push({
                id: messageId,
                chatSpaceId: chatSpace.id,
                providerMessageId: m.name,
                sourceHash,
                senderId,
                senderName,
                senderEmail,
                text: cleanText(m.text || ""),
                formattedText: cleanText(m.formattedText || m.text || ""),
                sentAt,
                rawMetadata: m,
              });

              if (m.attachment && Array.isArray(m.attachment)) {
                for (const att of m.attachment) {
                  const attFilename = att.contentName || att.name || "anexo";
                  batchAttachments.push({
                    id: crypto.randomUUID(),
                    chatMessageId: messageId,
                    filename: attFilename,
                    relativePath: att.downloadUri || "",
                    mimeType: att.contentType || "application/octet-stream",
                  });
                  totalAttachmentsInserted++;
                }
              }

              if (appUser) {
                batchUserAccess.push({
                  id: crypto.randomUUID(),
                  chatMessageId: messageId,
                  appUserId: appUser.id,
                  grantedVia: "PARTICIPANT",
                });
              }

              totalMessagesInserted++;
              existingHashes.add(sourceHash);
            }

            // Flush batch
            const isLast = mIdx === messages.length - 1;
            if (batchMessages.length >= BATCH_SIZE || (isLast && batchMessages.length > 0)) {
              try {
                await prisma.chatMessage.createMany({
                  data: batchMessages,
                  skipDuplicates: true,
                });

                if (batchAttachments.length > 0) {
                  await prisma.chatAttachment.createMany({
                    data: batchAttachments,
                    skipDuplicates: true,
                  }).catch(() => {});
                }

                if (batchUserAccess.length > 0) {
                  await prisma.chatUserAccess.createMany({
                    data: batchUserAccess,
                    skipDuplicates: true,
                  }).catch(() => {});
                }
              } catch (err: any) {
                console.warn(`[GoogleChatSyncService] Falha ao gravar lote de mensagens:`, err.message);
              }

              batchMessages = [];
              batchAttachments = [];
              batchUserAccess = [];
            }

            // Progress update
            if (mIdx % 100 === 0 || isLast) {
              const ratio = (mIdx + 1) / messages.length;
              const chunkProgress = Math.min(
                95,
                Math.round(spaceStartPercent + (spaceEndPercent - spaceStartPercent) * ratio)
              );
              setChatSyncProgress(normalizedEmail, {
                status: "syncing",
                percent: chunkProgress,
                currentSpaceIndex: i + 1,
                totalSpaces: allowedSpaces.length,
                currentSpaceName: displayName || `Espaço ${i + 1}`,
                totalMessages: totalMessagesInserted,
                message: `Espaço ${i + 1} de ${allowedSpaces.length} (${chunkProgress}%): ${displayName || "Espaço"} (${totalMessagesInserted} msgs)...`,
              });
            }
          }
        }
      }

      // 10. Save JSON dump to disk (only SPACE and GROUP_CHAT)
      setChatSyncProgress(normalizedEmail, {
        status: "saving",
        percent: 96,
        message: "A guardar arquivo de exportação e a consolidar base de dados...",
      });

      const exportFile = path.join(userStorageDir, `google-chat-${normalizedEmail}-export.json`);
      await fsp.writeFile(
        exportFile,
        JSON.stringify({ spaces: allowedSpaces, syncedAt: new Date().toISOString() }, null, 2)
      );

      const stat = await fsp.stat(exportFile);

      // 11. Create or update BackupArtifact
      let artifact = await prisma.backupArtifact.findFirst({
        where: { backupRequestId: backupReq.id },
      });

      const filename = path.basename(exportFile);
      const fileSha256 = crypto.createHash("sha256").update(fs.readFileSync(exportFile)).digest("hex");

      if (!artifact) {
        artifact = await prisma.backupArtifact.create({
          data: {
            backupRequestId: backupReq.id,
            relativePath: path.relative(APP_STORAGE_ROOT, exportFile).replace(/\\/g, "/"),
            originalFilename: filename,
            storedFilename: filename,
            bytes: BigInt(stat.size),
            sha256: fileSha256,
            mimeType: "application/json",
            origin: "GOOGLE_CHAT_API",
            isVerified: true,
            verifiedAt: new Date(),
          },
        });
      } else {
        artifact = await prisma.backupArtifact.update({
          where: { id: artifact.id },
          data: {
            relativePath: path.relative(APP_STORAGE_ROOT, exportFile).replace(/\\/g, "/"),
            bytes: BigInt(stat.size),
            sha256: fileSha256,
            isVerified: true,
            verifiedAt: new Date(),
          },
        });
      }

      // 12. Update ChatArchive & BackupRequest to READY
      await prisma.chatArchive.update({
        where: { id: chatArchive.id },
        data: {
          totalSpaces: allowedSpaces.length,
          totalMessages: totalMessagesInserted,
          totalAttachments: totalAttachmentsInserted,
          status: "READY",
          processedAt: new Date(),
        },
      });

      await prisma.backupRequest.update({
        where: { id: backupReq.id },
        data: {
          status: "READY",
          format: "ZIP",
        },
      });

      await prisma.backupEvent.create({
        data: {
          backupRequestId: backupReq.id,
          fromStatus: "PROCESSING",
          toStatus: "READY",
          message: `Sincronização do Google Chat concluída. ${allowedSpaces.length} espaços e ${totalMessagesInserted} mensagens montadas no sistema.`,
        },
      });

      await logAudit({
        actorUserId,
        action: "BACKUP_DOWNLOADED",
        entityType: "BACKUP",
        entityId: backupReq.id,
        metadata: {
          operation: "GOOGLE_CHAT_API_SYNC",
          userEmail: normalizedEmail,
          totalSpaces: allowedSpaces.length,
          totalMessages: totalMessagesInserted,
        },
      });

      setChatSyncProgress(normalizedEmail, {
        status: "completed",
        percent: 100,
        totalSpaces: allowedSpaces.length,
        totalMessages: totalMessagesInserted,
        message: `Concluído! ${allowedSpaces.length} espaços e ${totalMessagesInserted} mensagens indexadas com sucesso.`,
      });

      console.log(
        `[GoogleChatSyncService] Concluído com sucesso para ${normalizedEmail}: ${allowedSpaces.length} espaços, ${totalMessagesInserted} mensagens.`
      );

      return {
        success: true,
        totalSpaces: allowedSpaces.length,
        totalMessages: totalMessagesInserted,
        totalAttachments: totalAttachmentsInserted,
        message: `Google Chat sincronizado e montado com sucesso! ${allowedSpaces.length} espaços e ${totalMessagesInserted} mensagens indexadas.`,
      };
    } catch (err: any) {
      setChatSyncProgress(normalizedEmail, {
        status: "error",
        percent: 100,
        message: `Falha na sincronização: ${err.message}`,
      });
      throw err;
    }
  }
}

export const googleChatSyncService = new GoogleChatSyncService();
