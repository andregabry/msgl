import { prisma } from "../prisma";
import { logAudit } from "../audit/audit.service";

export interface GetMessagesParams {
  spaceId: string;
  appUserId: string;
  role: string;
  limit?: number;
  cursor?: string;
  startDate?: Date;
  endDate?: Date;
  query?: string;
  order?: "asc" | "desc";
}

export interface SearchMessagesParams {
  appUserId: string;
  role: string;
  query: string;
  spaceId?: string;
  participantEmail?: string;
  startDate?: Date;
  endDate?: Date;
  limit?: number;
}

export class ChatQueryService {
  /**
   * Synchronize explicit chat_user_access records for a specific user based on their participation.
   */
  public async syncUserChatAccess(appUserId: string) {
    try {
      const appUser = await prisma.appUser.findUnique({
        where: { id: appUserId },
        select: { id: true, email: true, displayName: true },
      });
      if (!appUser) return;

      const userEmail = appUser.email.toLowerCase();

      // Find all non-DM spaces where this user sent messages
      const authorizedSpaces = await prisma.chatSpace.findMany({
        where: {
          spaceType: { not: "DIRECT_MESSAGE" },
          messages: { some: { senderEmail: { equals: userEmail, mode: "insensitive" } } },
        },
        select: { id: true },
      });
      const spaceIds = authorizedSpaces.map((s) => s.id);

      // Find all messages in those spaces (or sent by this user in non-DM spaces)
      const messages = await prisma.chatMessage.findMany({
        where: {
          chatSpace: { spaceType: { not: "DIRECT_MESSAGE" } },
          OR: [
            { senderEmail: { equals: userEmail, mode: "insensitive" } },
            { chatSpaceId: { in: spaceIds } },
          ],
        },
        select: { id: true },
      });

      if (messages.length > 0) {
        await prisma.chatUserAccess.createMany({
          data: messages.map((m) => ({
            chatMessageId: m.id,
            appUserId: appUser.id,
            grantedVia: "PARTICIPANT",
          })),
          skipDuplicates: true,
        });
      }
    } catch (err) {
      console.error("[ChatQueryService] Falha ao sincronizar chat_user_access:", err);
    }
  }

  /**
   * Helper to build Prisma where clause ensuring a ChatSpace belongs to the specified user.
   * Matches non-DM spaces from the user's backup archive, where they sent messages, where they are a participant,
   * or where userAccess was granted. DIRECT_MESSAGE is permanently excluded.
   */
  public getAuthorizedSpaceWhere(appUserId: string, userEmail: string, _displayName?: string) {
    return {
      spaceType: { not: "DIRECT_MESSAGE" },
      OR: [
        {
          chatArchive: {
            backupRequest: {
              entityEmail: { equals: userEmail, mode: "insensitive" as const },
            },
          },
        },
        {
          messages: {
            some: {
              userAccess: {
                some: { appUserId },
              },
            },
          },
        },
        {
          messages: {
            some: {
              senderEmail: { equals: userEmail, mode: "insensitive" as const },
            },
          },
        },
        {
          messages: {
            some: {
              participants: {
                some: {
                  userEmail: { equals: userEmail, mode: "insensitive" as const },
                },
              },
            },
          },
        },
      ],
    };
  }

  /**
   * List spaces where the user has access (SPACE and GROUP_CHAT only; DIRECT_MESSAGE is permanently removed).
   * STRICT PRIVACY & SECURITY: Under no circumstances can any user (even ADMIN) view chat spaces of other accounts.
   * Access is strictly restricted to the authenticated responsible user account.
   */
  public async getUserSpaces(appUserId: string, _role?: string) {
    const appUser = await prisma.appUser.findUnique({
      where: { id: appUserId },
      select: { id: true, email: true, displayName: true, chatAllowSpaces: true },
    });
    if (!appUser) return [];

    const allowSpaces = appUser.chatAllowSpaces ?? true;
    if (!allowSpaces) {
      return [];
    }

    const userEmail = appUser.email.toLowerCase();

    // Trigger sync in background to ensure database records are persistent
    this.syncUserChatAccess(appUserId).catch(() => {});

    // STRICT ISOLATION: Always filter non-DM spaces belonging to this user account only
    const authorizedWhere = this.getAuthorizedSpaceWhere(appUserId, userEmail, appUser.displayName);

    const spaces = await prisma.chatSpace.findMany({
      where: authorizedWhere,
      include: {
        _count: {
          select: { messages: true },
        },
      },
      orderBy: { displayName: "asc" },
    });

    return spaces;
  }

  /**
   * Get chronological messages for a conversation space with pagination.
   * STRICT PRIVACY: Verifies that the space belongs to the authenticated user and is not a DIRECT_MESSAGE.
   */
  public async getSpaceMessages(params: GetMessagesParams) {
    const { spaceId, appUserId, role, limit = 100, cursor, startDate, endDate, query, order = "asc" } = params;

    const appUser = await prisma.appUser.findUnique({
      where: { id: appUserId },
      select: { id: true, email: true, displayName: true, chatAllowSpaces: true },
    });
    if (!appUser) {
      throw new Error("Utilizador não encontrado.");
    }
    const userEmail = appUser.email.toLowerCase();

    const allowSpaces = appUser.chatAllowSpaces ?? true;
    if (!allowSpaces) {
      throw new Error("O seu acesso aos espaços e grupos de chat está restrito pelo Administrador.");
    }

    // STRICT ISOLATION: Verify that this specific space belongs to the user and is not DIRECT_MESSAGE
    const authorizedWhere = this.getAuthorizedSpaceWhere(appUserId, userEmail, appUser.displayName);
    const authorizedSpace = await prisma.chatSpace.findFirst({
      where: {
        id: spaceId,
        ...authorizedWhere,
      },
      select: { id: true, spaceType: true },
    });

    if (!authorizedSpace || authorizedSpace.spaceType === "DIRECT_MESSAGE") {
      throw new Error("Não tem permissão para aceder a esta conversa arquivada.");
    }

    const whereClause: any = {
      chatSpaceId: spaceId,
    };

    if (startDate || endDate) {
      whereClause.sentAt = {};
      if (startDate) whereClause.sentAt.gte = startDate;
      if (endDate) whereClause.sentAt.lte = endDate;
    }

    if (query && query.trim() !== "") {
      whereClause.text = {
        contains: query.trim(),
        mode: "insensitive",
      };
    }

    const totalCount = await prisma.chatMessage.count({
      where: whereClause,
    });

    const safeLimit = Math.max(1, Math.min(limit, 10000));

    const messages = await prisma.chatMessage.findMany({
      where: whereClause,
      take: safeLimit + 1,
      cursor: cursor ? { id: cursor } : undefined,
      skip: cursor ? 1 : 0,
      orderBy: { sentAt: order },
      include: {
        participants: true,
        attachments: true,
      },
    });

    let nextCursor: string | undefined = undefined;
    if (messages.length > safeLimit) {
      messages.pop();
      nextCursor = messages[messages.length - 1]?.id;
    }

    return {
      messages,
      nextCursor,
      totalCount,
    };
  }

  /**
   * Full-text search across accessible messages.
   * STRICT PRIVACY: Only searches within spaces belonging to the authenticated user.
   */
  public async searchMessages(params: SearchMessagesParams) {
    const { appUserId, role, query, spaceId, participantEmail, startDate, endDate, limit = 30 } = params;

    const userSpaces = await this.getUserSpaces(appUserId, role);
    const accessibleSpaceIds = userSpaces.map((s) => s.id);
    if (accessibleSpaceIds.length === 0) {
      return [];
    }

    if (spaceId && !accessibleSpaceIds.includes(spaceId)) {
      return [];
    }

    const whereClause: any = {
      chatSpaceId: spaceId ? spaceId : { in: accessibleSpaceIds },
    };

    if (participantEmail) {
      whereClause.OR = [
        { senderEmail: { contains: participantEmail, mode: "insensitive" } },
        { participants: { some: { userEmail: { contains: participantEmail, mode: "insensitive" } } } },
      ];
    }

    if (startDate || endDate) {
      whereClause.sentAt = {};
      if (startDate) whereClause.sentAt.gte = startDate;
      if (endDate) whereClause.sentAt.lte = endDate;
    }

    if (query && query.trim() !== "") {
      whereClause.text = {
        contains: query.trim(),
        mode: "insensitive",
      };
    }

    const results = await prisma.chatMessage.findMany({
      where: whereClause,
      take: limit,
      orderBy: { sentAt: "desc" },
      include: {
        chatSpace: { select: { id: true, displayName: true, spaceType: true } },
        attachments: true,
        participants: true,
      },
    });

    return results;
  }
}

export const chatQueryService = new ChatQueryService();
