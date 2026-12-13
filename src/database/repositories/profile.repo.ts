import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { Mood } from "../../services/emotion.service";

export type TopicEntry = { topic: string; lastMentioned: string };

export class ProfileRepository {
  getByUserId(userId: string) {
    return prisma.userProfile.findUnique({ where: { userId } });
  }

  // Сохранить/обновить настроение собеседника. Fire-and-forget-safe: не бросает наружу.
  async updateMood(userId: string, mood: Mood) {
    try {
      return await prisma.userProfile.upsert({
        where: { userId },
        update: { currentMood: mood, moodUpdatedAt: new Date() },
        create: {
          userId,
          topicsDiscussed: [] as Prisma.InputJsonValue,
          personalityNotes: "",
          currentMood: mood,
          moodUpdatedAt: new Date(),
        },
      });
    } catch (error) {
      console.error("[ProfileRepo] Не удалось сохранить настроение:", error);
      return null;
    }
  }

  // Сохранить свежую память: факты (personalityNotes) + темы (topicsDiscussed).
  async saveMemory(userId: string, personalityNotes: string, topics: TopicEntry[]) {
    return prisma.userProfile.upsert({
      where: { userId },
      update: {
        personalityNotes,
        topicsDiscussed: topics as unknown as Prisma.InputJsonValue,
        lastMemoryUpdateAt: new Date(),
      },
      create: {
        userId,
        personalityNotes,
        topicsDiscussed: topics as unknown as Prisma.InputJsonValue,
        lastMemoryUpdateAt: new Date(),
      },
    });
  }
}

export const profileRepo = new ProfileRepository();
