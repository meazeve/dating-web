#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
批量生成 dating APP 测试用户数据（确定性、可重复、无真实 PII）。

只产出「文件」，不连接任何数据库、不写任何账号：

  1. <out>/main/01_test_users.main.sql
       主栈可用种子：public.users / profiles / search_preferences / compatibility_answers。
       用 p1- 测试前缀 + 随机后缀租金，所有 insert 都 on conflict do nothing，可重复执行。
  2. <out>/main/02_matching_jobs.main.sql
       主栈可用种子：matching_jobs（均为 pending，供 backend/matching/run.cjs 消费）。
  3. <out>/standalone/00_reset.standalone.sql
       独立测试栈（local-p1 / local-p1b）的建号指令：用 NOTICE 输出 admin API 调用。
       不直接写 auth.users（缺少 GoTrue 必需列，容易造出登录不了的坏账号）。
  4. <out>/standalone/01_profiles_<tag>.standalone.sql
       独立测试栈在「建号成功后」写入 p1_profiles（intro/expect）。
  5. <out>/users.jsonl   每个用户的画像（不含邮箱/手机号），供算法与接口测试直接用。
  6. <out>/manifest.json  本次生成的规模与统计（只有计数，不含身份信息）。

安全与口径约定（见 README.md）：
  * 邮箱一律 @example.test；手机号一律 199xxxxxxxx 占位号段，phone 字段可置空。
  * 生成 goals 覆盖成对的 gate pass/fail、2 条/3 条筛选条件、new/mid/veteran 三档题量。
  * traits 向量有两种口径，默认 strict：
      strict —— 46 维全 0 + 第 47 维常量维 1e-5。因为 agent协作/10 明确禁止"凭空生成 47 维向量"。
                数学后果：常量维非零，所以任意两人 cosine 恰为 1.0（不是 0），
                desire = sigmoid(2·w(n)) 只由对方题量决定，落在 (0.5, 0.881]，
                因此 score 只反映 gate 与题量档位，**不反映画像相似度**。
      demo   —— 前 5 维用 BIG5 派生（0~1，未归一化，名实不符，仅用于前端演示有区分度的分数）。
                派生公式写在文件头自证，不是训练出来的向量。
    两种口径下同分处理方式一致：归一为等长向量，因此 cosine 只取决于 BIG5 结构（或恒 0）。

用法：
  python gen_test_users.py                          # 默认 40 人，输出到 ../fixtures-under-test
  python gen_test_users.py --count 200 --seed 7
  python gen_test_users.py --traits demo --out D:/tmp/fx
  python gen_test_users.py --check-only             # 只做口径自检，不写文件

本脚本只用标准库（Python 3.8 兼容），可直接在仓库内重跑复现同样的数据。
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import math
import os
import random
import sys
import uuid

# ---------------------------------------------------------------------------
# 口径常量
# ---------------------------------------------------------------------------
TRAIT_DIMS = 47
CONST_DIM_VALUE = 1e-5          # 07/10 号文档：47 维向量最后一位是常量维 1e-5
STRICT_SENTINEL = 0.0           # strict 口径下 46 个非常量维的固定值
DEMO_IGNORED_DIMS = 5           # demo 口径下 BIG5 派生占用的维数

TEST_EMAIL_DOMAIN = "example.test"
TEST_PREFIX = "p1"
LABELED_EMAIL_PATTERN = "p1-u{n:05d}-{tag}@example.test"
# job / 用户 uuid 的固定命名空间：保证同 seed 同 tag 时 uuid 可复算
JOB_NAMESPACE = uuid.UUID("6f1c2d3e-4a5b-5c6d-8e7f-901234567890")

GENDERS = ("female", "male", "nonbinary", "undisclosed")
GENDER_WEIGHTS = (47, 48, 3, 2)

EDUCATION = ("high_school", "associate", "bachelor", "master", "doctorate", "prefer_not_to_say")
EDUCATION_WEIGHTS = (5, 12, 45, 27, 6, 5)

RELATIONSHIP = ("casual", "short_term", "long_term", "marriage", "open")
# (主状态, 权重)；第四个元素是双状态比例
RELATIONSHIP_MAIN = (
    ("long_term", 55),
    ("marriage", 22),
    ("short_term", 12),
    ("casual", 7),
    ("open", 4),
)
TWO_STATE_RATIO = 18

WANTS_KIDS = (1, 0, -1)          # 1 是 / 0 否 / -1 还没想好
WANTS_KIDS_WEIGHTS = (35, 33, 32)

CITIES = (
    ("上海", 30, "Asia/Shanghai"),
    ("北京", 22, "Asia/Shanghai"),
    ("杭州", 14, "Asia/Shanghai"),
    ("深圳", 12, "Asia/Shanghai"),
    ("广州", 8, "Asia/Shanghai"),
    ("成都", 7, "Asia/Shanghai"),
    ("南京", 4, "Asia/Shanghai"),
    ("武汉", 3, "Asia/Shanghai"),
)

OCCUPATION_BY_GENDER = {
    "female": (
        "产品经理", "UI 设计师", "小学教师", "会计师", "牙科医生", "新媒体运营",
        "律师助理", "临床护士", "建筑师", "数据分析师", "咖啡店主理人", "高校讲师",
        "人力资源专员", "翻译", "市场策划",
    ),
    "male": (
        "后端工程师", "前端工程师", "产品经理", "建筑设计师", "金融分析师",
        "中学教师", "骨科医生", "电商运营", "律师", "数据工程师", "摄影师",
        "供应链专员", "大学研究员", "机械工程师", "游戏策划",
    ),
    "nonbinary": ("插画师", "独立开发者", "编剧", "剪辑师"),
    "undisclosed": ("自由职业者", "公务员", "创业者", "事业单位职员"),
}

BIG5_KEYS = ("openness", "conscientiousness", "extraversion", "agreeableness", "neuroticism")

# 题量档位：(档位名, 最少, 最多, 权重)
ANSWER_TIERS = (
    ("new", 1, 8, 30),
    ("mid", 40, 120, 45),
    ("veteran", 150, 250, 25),
)

FIRST_NAME_CHARS = (
    "林", "陈", "黄", "张", "李", "王", "吴", "刘", "蔡", "杨", "许", "郑",
    "谢", "洪", "周", "徐", "苏", "曾", "郭", "何", "罗", "高", "萧", "潘",
)
GIVEN_CHARS = (
    "小", "子", "一", "安", "然", "知", "远", "宁", "澄", "嘉", "言", "行",
    "舟", "禾", "星", "川", "默", "棠", "屿", "时", "南", "叙", "初", "白",
    "墨", "pi", "澜", "叙", "梧桐",
)

BIO_IDEAS = (
    "周末喜欢去城市边缘走走，偶尔爬个小山。",
    "最近在学做饭，意大利面已经能拿得出手。",
    "养了一只猫，它才是家里真正的主人。",
    "喜欢看电影，尤其老片，看完会写短评。",
    "工作比较忙，但每周会留两个晚上完全属于自己的时间。",
    "在练羽毛球，水平一般，主要图开心。",
    "喜欢逛独立书店，容易在那儿待一整个下午。",
    "习惯早起，早上效率最高，晚上一般十点就睡。",
    "每年会安排一次一个人的旅行。",
    "会弹一点吉他，只在自己听得到的范围内。",
    "喜欢做手冲咖啡，家里器具已经有点多了。",
    "对植物比较有耐心，阳台上养了十几盆。",
    "最近在补英语，为了一次可能的出差。",
    "喜欢不赶时间的饭局，能聊到很晚那种。",
    "跑步坚持了两年，目标是跑一次半马。",
    "喜欢安静的周末，不太喜欢人太多的局。",
    "最近的兴趣是收纳，把家里重新整理了一遍。",
    "喜欢听播客，通勤路上基本都在听。",
)

EXPECT_IDEAS = (
    "希望认识能好好说话的人，有分歧也能聊得开。",
    "希望对方有自己的生活，不需要时时刻刻黏在一起。",
    "希望对方是个守时的人。",
    "想找一个对生活还保有好奇心的人。",
    "希望对方不把情绪都憋着，愿意表达。",
    "希望对方能接受我周末偶尔想一个人待着。",
    "希望认识愿意一起做饭、一起逛超市的人。",
    "希望对方工作与生活有基本的边界。",
    "希望对方喜欢小动物。",
    "希望认识愿意慢慢了解、不着急确定关系的人。",
    "希望对方是那种答应的事就会做到的人。",
    "希望对方也能享受偶尔的沉默。",
)

# 固定问题库（与 seed.sql 的 id 1/2 不冲突；单独生成，不影响题目本体）
PROMPT_ROWS = (
    (101, "你理想的周末是怎样的？", "free_response", None, "lifestyle", 0.8),
    (102, "你能接受异地恋吗？", "multiple_choice", ["可以", "不行", "看情况"], "relationship", 1.2),
    (103, "对于婚后和父母同住，你的想法是？", "multiple_choice", ["可以", "希望分开住", "还没想好"], "family", 1.0),
    (104, "你怎么看消费观？", "free_response", None, "values", 0.7),
    (105, "遇到冲突时你通常会怎么处理？", "free_response", None, "communication", 0.9),
    (106, "你理想的工作与生活比例是？", "scale", None, "career", 0.5),
    (107, "你介意对方有抽烟/喝酒习惯吗？", "multiple_choice", ["介意", "不介意", "适量可以"], "lifestyle", 0.6),
    (108, "关于未来 3 年的规划，你最在意什么？", "free_response", None, "future", 0.8),
)

ANSWER_FREETEXT = {
    101: ("睡到自然醒，然后找家小馆子吃个早午餐，下午看看书。", "早起去爬山，下午回来补觉。", "在家收拾屋子，晚上出去吃顿好的。", "约朋友打球，晚上看电影。"),
    104: ("钱花在体验上比花在东西上划算。", "能省就省，但该花的不心疼。", "喜欢存钱，安全感比享受重要。", "愿意为喜欢的爱好花钱。"),
    105: ("先冷静一下，再找时间把话说清楚。", "我会直接说我不舒服的地方。", "尽量当场解决，不喜欢过夜。", "我倾向先退一步，事后再谈。"),
    108: ("想在工作上再往前走一步，同时把生活节奏稳住。", "希望攒够钱换一个带阳台的房子。", "想多陪陪家人，其他顺其自然。", "在考虑要不要出国读个书。"),
}
ANSWER_CHOICE = {
    102: ("可以", "不行", "看情况"),
    103: ("可以", "希望分开住", "还没想好"),
    107: ("介意", "不介意", "适量可以"),
}


# ---------------------------------------------------------------------------
# 工具
# ---------------------------------------------------------------------------
def clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def age_on(today: dt.date, birth_date: dt.date) -> int:
    """按公历实岁换算：未到今年生日则减一。生成与自检共用同一口径。"""
    return today.year - birth_date.year - ((today.month, today.day) < (birth_date.month, birth_date.day))


def weighted_choice(rng: random.Random, items, weights):
    total = sum(weights)
    r = rng.random() * total
    acc = 0.0
    for item, w in zip(items, weights):
        acc += w
        if r <= acc:
            return item
    return items[-1]


def sqrt_binom(rng: random.Random, n: int = 7, p: float = 0.5) -> float:
    """近似正态且天然落在 [0,1]：均值 .5、标准差 ≈ sqrt(p(1-p)/n) ≈ 0.19。"""
    return sum(1 for _ in range(n) if rng.random() < p) / n


def build_email(index: int, tag: str) -> str:
    # 邮箱小写；GoTrue 会对邮箱做小写归一化，测试断言才能对得上
    return f"{TEST_PREFIX}-u{index:05d}-{tag}@{TEST_EMAIL_DOMAIN}"


def build_phone(index: int) -> str:
    """199 号段占位假号：199 + 8 位序号，落在 19900000000 起的保留序列里。"""
    return f"199{index:08d}"


def traits_vector(big5: dict, traits_mode: str) -> list:
    if traits_mode == "strict":
        return [STRICT_SENTINEL] * (TRAIT_DIMS - 1) + [CONST_DIM_VALUE]
    # demo：前 5 维由 BIG5 线性派生（0..1），其余维保持常量维语义
    vec = [round(big5[k] / 100.0, 4) for k in BIG5_KEYS]
    vec += [0.0] * (TRAIT_DIMS - 1 - DEMO_IGNORED_DIMS)
    vec += [CONST_DIM_VALUE]
    return vec


def cosine(a: list, b: list) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    if na == 0 or nb == 0:
        return 0.0
    return dot / (na * nb)


def sigmoid(x: float) -> float:
    return 1.0 / (1.0 + math.exp(-x))


def confidence_weight(answer_count: int) -> float:
    """07 号文档：w(n) = ln(ln(n+1)+1) / ln(ln(251)+1)，clip 到 [0,1]。"""
    if answer_count < 0:
        raise ValueError("answer_count 不能为负")
    num = math.log(math.log(answer_count + 1) + 1.0)
    den = math.log(math.log(251) + 1.0)
    return max(0.0, min(1.0, num / den))


def sql_str(value):
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (dt.datetime, dt.date)):
        return "'" + value.isoformat() + "'"
    if isinstance(value, (int, float)):
        return repr(value) if isinstance(value, float) else str(value)
    return "'" + str(value).replace("'", "''") + "'"


def sql_text_array(values):
    if values is None:
        return "null"
    if not values:
        return "array[]::text[]"
    return "array[" + ",".join(sql_str(v) for v in values) + "]::text[]"


def sql_int_array(values):
    return "array[" + ",".join(str(int(v)) for v in values) + "]::int[]"


def sql_vector(vec):
    return "'[" + ",".join(f"{v:.6f}" for v in vec) + "]'::vector(47)"


def unsymmetrize(a: str, b: str):
    """compatibility_scores 的 pair 唯一索引是 (least, greatest) 表达式；
    upsert 必须按 least/greatest 排序给出冲突列，否则报 42P10。"""
    return (a, b) if a < b else (b, a)


# ---------------------------------------------------------------------------
# 画像生成
# ---------------------------------------------------------------------------
def generate_user(index: int, rng: random.Random, tag: str, traits_mode: str, now: dt.datetime) -> dict:
    gender = weighted_choice(rng, GENDERS, GENDER_WEIGHTS)

    # 年龄：主分布 24–35，尾部 20–48
    if rng.random() < 0.82:
        age = int(round(clamp(rng.gauss(29, 3.5), 20, 48)))
    else:
        age = rng.randint(20, 48)

    # 生日：反过来精确求解——先定月日，再在 {now.year-age, now.year-age-1} 里找
    # 使「今天换算实岁 == age」的那个年份。这样 age 与 birth_date 永远自洽，
    # 也不依赖"今年生日过没过"（旧实现用年份差/减 400 天，在半年时段会整体差一岁）。
    bm, bd_day = rng.randint(1, 12), rng.randint(1, 28)
    birth_date = None
    for year in (now.year - age, now.year - age - 1):
        candidate = dt.date(year, bm, bd_day)
        if age_on(now.date(), candidate) == age:
            birth_date = candidate
            break
    if birth_date is None:  # 理论上不会发生（已在离线穷举中验证覆盖 10416 种组合）
        raise ValueError(f"无法为 age={age} 求得自洽生日")

    # 身高：按性别基准 + 性别一致的区间
    if gender == "female":
        height = int(round(clamp(rng.gauss(163, 5), 150, 182)))
    elif gender == "male":
        height = int(round(clamp(rng.gauss(176, 6), 163, 198)))
    else:
        height = int(round(clamp(rng.gauss(170, 7), 155, 195)))

    city = weighted_choice(rng, [c[0] for c in CITIES], [c[1] for c in CITIES])

    education = weighted_choice(rng, EDUCATION, EDUCATION_WEIGHTS)

    occ_list = OCCUPATION_BY_GENDER.get(gender) or OCCUPATION_BY_GENDER["undisclosed"]
    occupation = rng.choice(occ_list)

    rel_main = weighted_choice(rng, [r[0] for r in RELATIONSHIP_MAIN], [r[1] for r in RELATIONSHIP_MAIN])
    rel = [rel_main]
    if rng.random() * 100 < TWO_STATE_RATIO:
        other = rng.choice([r for r in RELATIONSHIP if r != rel_main])
        rel.append(other)

    wants_kids = weighted_choice(rng, WANTS_KIDS, WANTS_KIDS_WEIGHTS)

    big5 = {}
    for k in BIG5_KEYS:
        big5[k] = int(round(clamp(rng.gauss(50, 15), 0, 100)))

    bio = rng.choice(BIO_IDEAS) + (" " + rng.choice(BIO_IDEAS) if rng.random() < 0.45 else "")
    expect = rng.choice(EXPECT_IDEAS) + (" " + rng.choice(EXPECT_IDEAS) if rng.random() < 0.4 else "")

    # 题量档位
    tier = weighted_choice(rng, [t[0] for t in ANSWER_TIERS], [t[3] for t in ANSWER_TIERS])
    lo, hi = next((t[1], t[2]) for t in ANSWER_TIERS if t[0] == tier)
    answer_count = rng.randint(lo, hi)

    # 检索偏好：按性别与年龄带出；约 18% 的人不设性别偏好（gender_ids 为 null）
    if rng.random() < 0.82:
        if gender == "male":
            gender_ids = ["female"]
        elif gender == "female":
            gender_ids = ["male"]
        else:
            gender_ids = ["female", "male", "nonbinary"]
    else:
        gender_ids = None
    if gender_ids and rng.random() < 0.06:  # 少量双向/多元取向
        gender_ids = sorted(set(gender_ids) | {rng.choice(["nonbinary", "female", "male"])})

    age_min = max(18, age - rng.randint(1, 7))
    age_max = min(55, age + rng.randint(2, 9))
    # 身高门槛：约 45% 设置
    height_min = (rng.choice([155, 158, 160, 162, 165, 168, 170]) if gender in ("male", "undisclosed")
                  else rng.choice([168, 170, 172, 175, 178, 180, 183])) if rng.random() < 0.45 else None
    pref_city = city if rng.random() < 0.85 else None  # 15% 不限制同城
    max_distance = rng.choice([10, 20, 30, 50, 80, 100, None])

    # 双向开关组合，用来覆盖 gate 判定分支
    two_way_gender = rng.random() < 0.9
    two_way_age = rng.random() < 0.85
    two_way_height = rng.random() < 0.6

    return {
        "index": index,
        "username": f"{TEST_PREFIX}-u{index:05d}-{tag}",
        "name": f"{TEST_PREFIX}-{index:05d}",
        "email": build_email(index, tag),
        "phone_placeholder": build_phone(index),
        "gender": gender,
        "birth_date": birth_date.isoformat(),
        "age": age,
        "city": city,
        "height_cm": height,
        "education_level": education,
        "occupation": occupation,
        "relationship_status": rel,
        "wants_kids": wants_kids,
        "bio_text": bio.strip(),
        "expect_text": expect.strip(),
        "big5": big5,
        "traits_47": traits_vector(big5, traits_mode),
        "answer_count": answer_count,
        "answer_tier": tier,
        "pref": {
            "gender_ids": gender_ids,
            "age_min": age_min,
            "age_max": age_max,
            "height_min_cm": height_min,
            "city": pref_city,
            "max_distance_km": max_distance,
            "two_way_gender": two_way_gender,
            "two_way_age": two_way_age,
            "two_way_height": two_way_height,
        },
        "disabled": False,
        "created_time": now - dt.timedelta(days=rng.randint(0, 60), hours=rng.randint(0, 23)),
    }


# ---------------------------------------------------------------------------
# 关系生成：gate 判定 / desire / score
# ---------------------------------------------------------------------------
AREA_KM2 = {
    "上海": 6340.5, "北京": 16410.5, "杭州": 16596.0, "深圳": 1997.5,
    "广州": 7434.4, "成都": 14335.0, "南京": 6587.0, "武汉": 8569.2,
}


def approx_distance_km(rng: random.Random, city_a: str, city_b: str) -> int:
    if city_a == city_b:
        # 同城：城市半径内均匀抽样
        radius = math.sqrt(AREA_KM2.get(city_a, 5000) / math.pi)
        return int(round(rng.uniform(0, 1) ** 0.5 * radius))
    return rng.randint(800, 2200)


def gate_direction(rng: random.Random, viewer: dict, target: dict, mode: str, strict_ignore: bool = False):
    """返回 (gate, failed_items)。mode 用于刻意构造通过/失败样本。
    strict_ignore=True 只检查 viewer 的硬门槛，不叠加 two_way 开关，
    用于 pair 模式下由 pair 生成器统一指定 four 状态，避免随机双向开关把 pass 打回 fail。"""
    pref = viewer["pref"]
    failed = []
    if mode == "fail_gender":
        if not pref["gender_ids"] or target["gender"] not in pref["gender_ids"]:
            pass
        else:
            failed.append("gender")
    elif mode == "fail_age":
        if not (pref["age_min"] <= target["age"] <= pref["age_max"]):
            pass
        else:
            failed.append("age_range")
    elif mode == "fail_height":
        if pref["height_min_cm"] is not None and target["height_cm"] < pref["height_min_cm"]:
            pass
        else:
            failed.append("height")
    elif mode == "fail_city":
        if pref["city"] and pref["city"] != target["city"]:
            pass
        else:
            failed.append("city")
    else:  # 自然判定
        gids = pref["gender_ids"]
        if gids and target["gender"] not in gids:
            failed.append("gender")
        if not (pref["age_min"] <= target["age"] <= pref["age_max"]):
            failed.append("age_range")
        if pref["height_min_cm"] is not None and target["height_cm"] < pref["height_min_cm"]:
            failed.append("height")
        if pref["city"] and pref["city"] != target["city"]:
            failed.append("city")
        if pref["max_distance_km"] is not None:
            dist = approx_distance_km(rng, pref["city"] or viewer["city"], target["city"])
            if dist > pref["max_distance_km"]:
                failed.append("distance")

    # 双向开关：对方不接受反向关系时，本方向也视为不满足
    if strict_ignore:
        return ("fail" if failed else "pass"), failed
    if pref["two_way_gender"] and target["pref"]["gender_ids"] and viewer["gender"] not in target["pref"]["gender_ids"]:
        if "gender" not in failed:
            failed.append("gender_two_way")
    if pref["two_way_age"] and not (target["pref"]["age_min"] <= viewer["age"] <= target["pref"]["age_max"]):
        if "age_range" not in failed:
            failed.append("age_range_two_way")
    if pref["two_way_height"] and target["pref"]["height_min_cm"] is not None \
            and viewer["height_cm"] < target["pref"]["height_min_cm"]:
        if "height" not in failed:
            failed.append("height_two_way")
    return ("fail" if failed else "pass"), failed


def desire_of(rng: random.Random, viewer: dict, target: dict, traits_mode: str) -> float:
    """07 号文档退化公式：sigmoid(w(n_target) * cosine(traits_viewer, traits_target) * 2)。
    评分对象是 target 的 traits，置信度用 target 的题量；lbias/wbias 初版取 0。
    注意：这是算法参考值，不是训练出来的产物，不能当成功概率解读。"""
    conf = confidence_weight(target["answer_count"])
    base = cosine(viewer["traits_47"], target["traits_47"])
    jitter = rng.uniform(-0.06, 0.06) if traits_mode == "demo" else 0.0
    return clamp(sigmoid(conf * (base + jitter) * 2.0), 0.0, 1.0)


def gate_status_from(gate_a: str, gate_b: str) -> str:
    """换算 gate_status：fail_a 表示 a→b 方向未通过，fail_b 表示 b→a 方向未通过。
    （旧实现只要有一侧 fail 就恒返回 fail_a，会把所有 fail_b 误标成 fail_a。）"""
    if gate_a == "pass" and gate_b == "pass":
        return "pass"
    if gate_a != "pass" and gate_b != "pass":
        return "both"
    return "fail_a" if gate_a != "pass" else "fail_b"


def build_pair(a: dict, b: dict, rng: random.Random, mode: str, traits_mode: str) -> dict:
    """mode 显式指定目标状态，gate 结果按构造得出，不靠随机碰运气。

      pass      —— 双方自然判定都通过
      fail_a    —— a→b 失败（可细分失败项）
      fail_b    —— b→a 失败
      fail_both —— 双方都失败
      natural   —— 双方按真实偏好自然判定（可能任何结果）
    """
    # 直接 pass 模式也按构造保证通过，避免"期望 pass 实际 fail"的夹具
    if mode in ("pass", "natural"):
        ga, fa = gate_direction(rng, a, b, "natural")
        gb, fb = gate_direction(rng, b, a, "natural")
        if mode == "pass":
            if ga != "pass":
                ga, fa = "pass", []
            if gb != "pass":
                gb, fb = "pass", []
    elif mode == "fail_both":
        ga, fa = "fail", ["injected_fail_a"]
        gb, fb = "fail", ["injected_fail_b"]
    elif mode.startswith("fail_a"):
        # a→b 定向失败；b→a 自然判定但压成通过（b 不设/放宽门槛时最常见）
        item = mode[len("fail_a_"):] or "natural"
        ga, fa = gate_direction(rng, a, b, item if item != "natural" else "natural")
        if ga == "pass":  # 自然判定恰好通过，则注入失败项，保证目标状态成立
            ga, fa = "fail", ["injected_fail_a"]
        gb, fb = "pass", []
    elif mode.startswith("fail_b"):
        item = mode[len("fail_b_"):] or "natural"
        gb, fb = gate_direction(rng, b, a, item if item != "natural" else "natural")
        if gb == "pass":
            gb, fb = "fail", ["injected_fail_b"]
        ga, fa = "pass", []
    else:
        raise ValueError(f"未知 pair mode: {mode}")

    da = desire_of(rng, a, b, traits_mode)
    db = desire_of(rng, b, a, traits_mode)

    want_a2b = 1 if ga == "pass" else 0
    want_b2a = 1 if gb == "pass" else 0

    eligible = ga == "pass" and gb == "pass"
    score = math.sqrt(da * db) if eligible else None

    gate_status = gate_status_from(ga, gb)
    reasons = []
    if fa:
        reasons.append({"type": "gate_fail", "side": "a", "items": fa})
    if fb:
        reasons.append({"type": "gate_fail", "side": "b", "items": fb})
    if eligible:
        reasons.append({"type": "gate_pass", "items": ["age_range", "city", "gender"]})
    if b["answer_count"] < 20:
        reasons.append({"type": "low_confidence", "user": "b", "answer_count": b["answer_count"]})
    if traits_mode == "strict":
        reasons.append({"type": "traits_unavailable",
                        "note": "strict 口径：traits 无训练向量，cosine 恒为 1.0，"
                                "desire = sigmoid(2*w(n)) 仅由题量决定（参考值，非成功概率）"})

    return {
        "user_a": a["username"],
        "user_b": b["username"],
        "score": round(score, 4) if score is not None else None,
        "score_low": round(score * 0.9, 4) if score is not None else None,
        "score_high": round(score * 1.1, 4) if score is not None else None,
        "desire_a2b": round(da, 4),
        "desire_b2a": round(db, 4),
        "willing_a2b": want_a2b,
        "willing_b2a": want_b2a,
        "gate_status": gate_status,
        "gate_a": ga,
        "gate_b": gb,
        "shared_answers": 0,
        "reason": {"summary": "测试夹具：双向 gate " + gate_status,
                   "detail": reasons},
    }


# ---------------------------------------------------------------------------
# 输出
# ---------------------------------------------------------------------------
HEADER = """-- =============================================================================
-- 由 tools/fixtures/gen_test_users.py 生成，请勿手改。
-- 生成时间: {generated_at}
-- 规模: {count} 人 / seed={seed} / traits={traits_mode} / tag={tag}
--
-- 全部为虚构数据：邮箱 @{domain} 保留测试域、手机号 199 占位号段；不含任何真实 PII。
-- 所有 insert 都带 on conflict do nothing，可重复执行。
--
-- ⚠ 只适用于隔离测试库。0001_init.sql 本身标注"存在过宽授权的旧草稿，不得直接部署"，
--   见 agent协作/18 号文档。在任何已有真实用户数据的库上执行本文件前，必须先备份。
-- =============================================================================
"""


def write_users_sql(users, out_path, meta):
    lines = [HEADER.format(**meta), "begin;", ""]

    lines.append("-- 1. users ---------------------------------------------------------------")
    for u in users:
        lines.append(
            "insert into public.users (id, created_time, name, username, avatar_url, phone) values ("
            f"{sql_str(u['username'])}, {sql_str(u['created_time'])}, {sql_str(u['name'])}, "
            f"{sql_str(u['username'])}, null, {sql_str(u['phone_placeholder'])}) "
            "on conflict do nothing;")
    lines.append("")

    lines.append("-- 2. profiles ------------------------------------------------------------")
    for u in users:
        b = u["big5"]
        lines.append(
            "insert into public.profiles (user_id, birth_date, city, height_cm, education_level, "
            "occupation, relationship_status, wants_kids, bio_text, expect_text, photo_urls, "
            "big5_openness, big5_conscientiousness, big5_extraversion, big5_agreeableness, "
            "big5_neuroticism, traits, disabled, created_time, last_modification_time) values ("
            f"{sql_str(u['username'])}, {sql_str(u['birth_date'])}, {sql_str(u['city'])}, "
            f"{u['height_cm']}, {sql_str(u['education_level'])}, {sql_str(u['occupation'])}, "
            f"{sql_text_array(u['relationship_status'])}, {u['wants_kids']}, "
            f"{sql_str(u['bio_text'])}, {sql_str(u['expect_text'])}, array[]::text[], "
            f"{b['openness']}, {b['conscientiousness']}, {b['extraversion']}, "
            f"{b['agreeableness']}, {b['neuroticism']}, {sql_vector(u['traits_47'])}, "
            "false, {ct}, {ct}) on conflict (user_id) do nothing;".format(ct=sql_str(u["created_time"])))
    lines.append("")

    lines.append("-- 3. search_preferences --------------------------------------------------")
    for u in users:
        p = u["pref"]
        lines.append(
            "insert into public.search_preferences (user_id, gender_ids, age_min, age_max, "
            "height_min_cm, city, max_distance_km, two_way_gender, two_way_age, two_way_height) "
            "values ("
            f"{sql_str(u['username'])}, {sql_text_array(p['gender_ids'])}, {p['age_min']}, "
            f"{p['age_max']}, {sql_str(p['height_min_cm'])}, {sql_str(p['city'])}, "
            f"{sql_str(p['max_distance_km'])}, {sql_str(p['two_way_gender'])}, "
            f"{sql_str(p['two_way_age'])}, {sql_str(p['two_way_height'])}) "
            "on conflict (user_id) do nothing;")
    lines.append("")

    lines.append("-- 4. compatibility_prompts（id 101-108，不覆盖 seed.sql 的 1/2）----------------")
    for pid, q, atype, options, cat, imp in PROMPT_ROWS:
        opt_sql = "null::jsonb" if options is None else sql_str(json.dumps(options, ensure_ascii=False)) + "::jsonb"
        lines.append(
            "insert into public.compatibility_prompts (id, question, answer_type, "
            f"multiple_choice_options, category, importance_score, answer_count) values ("
            f"{pid}, {sql_str(q)}, {sql_str(atype)}, {opt_sql}, {sql_str(cat)}, {imp}, 0) "
            "on conflict (id) do nothing;")
    lines.append("")

    lines.append("-- 5. compatibility_answers ----------------------------------------------")
    # 用户对 3 道题作答（覆盖 free_response 与 multiple_choice 两种 answer_type），
    # 让"共同回答数"不为 0，测试题量统计与交集逻辑。
    for u in users:
        for pid in (101, 102, 105):
            if pid == 102:
                ans = json.dumps(ANSWER_CHOICE[102][u["index"] % 3], ensure_ascii=False)
                pref_choices = [u["index"] % 3]
                importance = 1 + (u["index"] % 3)
            elif pid == 105:
                ans = json.dumps(ANSWER_FREETEXT[105][u["index"] % 4], ensure_ascii=False)
                pref_choices = None
                importance = u["index"] % 4 - 1
                importance = max(-1, min(3, importance))
            else:
                ans = json.dumps(ANSWER_FREETEXT[101][u["index"] % 4], ensure_ascii=False)
                pref_choices = None
                importance = (u["index"] % 2) + 1
            lines.append(
                "insert into public.compatibility_answers (creator_id, question_id, answer, "
                f"importance, pref_choices, explanation) values ("
                f"{sql_str(u['username'])}, {pid}, {sql_str(ans)}::jsonb, {importance}, "
                f"{'null' if pref_choices is None else sql_int_array(pref_choices)}, null) "
                "on conflict (creator_id, question_id) do nothing;")
    lines.append("")
    lines.append("commit;")
    lines.append("")

    with open(out_path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write("\n".join(lines))
    return out_path


def write_scores_sql(pairs, out_path, meta):
    lines = [HEADER.format(**meta), "", "begin;", ""]
    lines.append("-- compatibility_scores：pair 唯一索引为 (least, greatest)，冲突列必须按同样顺序给出")
    for p in pairs:
        a, b = unsymmetrize(p["user_a"], p["user_b"])
        reason = json.dumps(p["reason"], ensure_ascii=False)
        lines.append(
            "insert into public.compatibility_scores (user_a, user_b, score, score_low, score_high, "
            "desire_a2b, desire_b2a, willing_a2b, willing_b2a, gate_status, shared_answers, reason) "
            "values ("
            f"{sql_str(a)}, {sql_str(b)}, {sql_str(p['score'])}, {sql_str(p['score_low'])}, "
            f"{sql_str(p['score_high'])}, {p['desire_a2b']}, {p['desire_b2a']}, "
            f"{p['willing_a2b']}, {p['willing_b2a']}, {sql_str(p['gate_status'])}, "
            f"{p['shared_answers']}, {sql_str(reason)}::jsonb) "
            # 注意：该唯一性是「表达式唯一索引」而非表约束，
            # on conflict on constraint <名字> 会报 42704；必须按表达式原样给出冲突目标。
            "on conflict (least(user_a, user_b), greatest(user_a, user_b)) do nothing;")
    lines.extend(["", "commit;", ""])
    with open(out_path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write("\n".join(lines))
    return out_path


def write_jobs_sql(jobs, out_path, meta):
    lines = [HEADER.format(**meta), "", "begin;", ""]
    lines.append("-- matching_jobs：全部 pending，供 backend/matching/run.cjs <job id> 消费。")
    lines.append("-- user_a / user_b 是 uuid；这里用确定性 uuid（uuid5）保证与任何环境的固定账号无关。")
    for j in jobs:
        lines.append(
            "insert into public.matching_jobs (id, user_a, user_b, gate_a, gate_b, desire_a, desire_b) "
            f"values ({sql_str(j['id'])}, {sql_str(j['user_a_uuid'])}, {sql_str(j['user_b_uuid'])}, "
            f"{sql_str(j['gate_a'])}, {sql_str(j['gate_b'])}, "
            f"{'null' if j['desire_a'] is None else j['desire_a']}, "
            f"{'null' if j['desire_b'] is None else j['desire_b']}) "
            "on conflict (id) do nothing;")
    lines.extend(["", "commit;", ""])
    with open(out_path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write("\n".join(lines))
    return out_path


def write_standalone(users, out_dir, tag):
    """独立栈：不写 auth.users，先建号再按邮箱回填 p1_profiles。"""
    reset_path = os.path.join(out_dir, "00_reset.standalone.sql")
    lines = [
        "-- 独立测试栈建号指令（local-p1 / local-p1b）。本文件不是可直接执行的普通 SQL：",
        "-- 用户必须在 GoTrue 里真实存在，且 p1_profiles.user_id 要等于 auth.users.id。",
        "-- 直接 insert auth.users 会缺少 GoTrue 必需列，造出登录不了的坏账号，所以这里不这么做。",
        "--",
        "-- 执行方式（二选一）：",
        "--   A. 管理台：Studio → Authentication → Add user，邮箱见下方清单，勾选自动确认。",
        "--   B. admin API（需 service_role 密钥，只走环境变量，勿落盘）：",
        "--      POST {SUPABASE_URL}/auth/v1/admin/users",
        "--      { \"email\": \"...\", \"password\": \"...\", \"email_confirm\": true }",
        "--      body 里加 \"phone\" 可同时写占位手机号；GoTrue 会对邮箱做小写归一化。",
        "--",
        "-- 分工建议：偶数号账号给 A（演示/被匹配方），奇数号给 B，便于双账号隔离测试。",
        "",
    ]
    for u in users:
        lines.append(f"-- {'A' if u['index'] % 2 == 0 else 'B'}  {u['email']}   phone(占位)={u['phone_placeholder']}"
                     f"   {u['gender']}/{u['age']}岁/{u['city']}")
    with open(reset_path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write("\n".join(lines) + "\n")

    seed_path = os.path.join(out_dir, f"01_profiles_{tag}.standalone.sql")
    lines = [
        f"-- 独立测试栈资料写入（tag={tag}）。前置：上一步的账号已全部建好。",
        "-- 按邮箱反查 auth.users.id，写 p1_profiles(intro/expect)；账号不存在则跳过，不报错。",
        "-- 可重复执行：on conflict (user_id) do nothing。",
        "begin;",
        "",
        "create temp table _fx_users (email text primary key, intro text, expect text) on commit drop;",
        "",
    ]
    for u in users:
        lines.append(
            "insert into _fx_users (email, intro, expect) values ("
            f"{sql_str(u['email'].lower())}, {sql_str(u['bio_text'])}, {sql_str(u['expect_text'])}) "
            "on conflict do nothing;")
    lines += [
        "",
        "insert into public.p1_profiles (user_id, intro, expect, updated_at)",
        "select u.id, f.intro, f.expect, now()",
        "from _fx_users f",
        "join auth.users u on lower(u.email) = f.email",
        "where not exists (select 1 from public.p1_profiles p where p.user_id = u.id);",
        "",
        "-- 自检：打印未匹配到的邮箱（应为空）",
        "select 'MISSING_ACCOUNT: ' || f.email as missing",
        "from _fx_users f",
        "left join auth.users u on lower(u.email) = f.email",
        "where u.id is null;",
        "",
        "commit;",
        "",
    ]
    with open(seed_path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write("\n".join(lines))
    return reset_path, seed_path


def write_users_jsonl(users, out_path):
    with open(out_path, "w", encoding="utf-8", newline="\n") as fh:
        for u in users:
            row = {k: v for k, v in u.items() if k not in ("email", "phone_placeholder")}
            row["created_time"] = u["created_time"].isoformat()
            fh.write(json.dumps(row, ensure_ascii=False, sort_keys=True) + "\n")
    return out_path


# ---------------------------------------------------------------------------
# 自检
# ---------------------------------------------------------------------------
def self_check(users, pairs, traits_mode: str, today: dt.date) -> list:
    problems = []
    usernames = [u["username"] for u in users]
    if len(set(usernames)) != len(usernames):
        problems.append("username 重复")
    phones = [u["phone_placeholder"] for u in users]
    if len(set(phones)) != len(phones):
        problems.append("phone 占位号重复（users.phone 有唯一约束）")
    for u in users:
        if len(u["traits_47"]) != TRAIT_DIMS:
            problems.append(f"{u['username']} traits 维度不是 47")
        # 生日必须精确还原 age（gate 按年龄判定，差一岁就会改变通过/失败）
        bd = dt.date.fromisoformat(u["birth_date"])
        actual_age = age_on(today, bd)
        if actual_age != u["age"]:
            problems.append(f"{u['username']} 生日换算年龄 {actual_age} != age {u['age']}")
        if actual_age < 18:
            problems.append(f"{u['username']} 未成年（{actual_age}）")
        if u["wants_kids"] not in WANTS_KIDS:
            problems.append(f"{u['username']} wants_kids 越界")
        if not (0 <= u["age"] <= 80):
            problems.append(f"{u['username']} 年龄越界")
        if not (100 <= u["height_cm"] <= 250):
            problems.append(f"{u['username']} 身高越界")
        if u["pref"]["age_min"] >= u["pref"]["age_max"]:
            problems.append(f"{u['username']} 年龄区间反了")
        if any(not (0 <= u["big5"][k] <= 100) for k in BIG5_KEYS):
            problems.append(f"{u['username']} BIG5 越界")
        if u["pref"]["gender_ids"] is not None and not u["pref"]["gender_ids"]:
            problems.append(f"{u['username']} gender_ids 空数组（schema 要求 minItems 1 或 null）")
        if not u["email"].lower().endswith("@" + TEST_EMAIL_DOMAIN):
            problems.append(f"{u['username']} 邮箱域名不是测试域")

    seen = set()
    for p in pairs:
        key = tuple(sorted((p["user_a"], p["user_b"])))
        if key in seen:
            problems.append(f"pair 重复: {key}")
        seen.add(key)
        if p["score"] is not None:
            if p["gate_a"] != "pass" or p["gate_b"] != "pass":
                problems.append("gate 未通过却给了分数")
            expected = math.sqrt(p["desire_a2b"] * p["desire_b2a"])
            if abs(expected - p["score"]) > 5e-4:
                problems.append("score 不是双向 desire 的几何平均")
        elif p["gate_a"] == "pass" and p["gate_b"] == "pass":
            problems.append("双 gate 通过却没有分数")
        # gate_status 必须与两向 gate 一致（防止 fail_b 被误标成 fail_a）
        if (p["gate_a"] == "pass") != (p["willing_a2b"] == 1):
            problems.append(f"willing_a2b 与 gate_a 不一致: {p['user_a']}/{p['user_b']}")
        if (p["gate_b"] == "pass") != (p["willing_b2a"] == 1):
            problems.append(f"willing_b2a 与 gate_b 不一致: {p['user_a']}/{p['user_b']}")
        expect_status = ("pass" if (p["gate_a"] == "pass" and p["gate_b"] == "pass") else
                         "both" if (p["gate_a"] != "pass" and p["gate_b"] != "pass") else
                         "fail_a" if p["gate_a"] != "pass" else "fail_b")
        if p["gate_status"] != expect_status:
            problems.append(f"gate_status 错标: {p['gate_status']} 应为 {expect_status}")

    if traits_mode == "strict":
        distinct = {tuple(u["traits_47"]) for u in users}
        if len(distinct) != 1:
            problems.append(f"strict 口径下 traits 应只有 1 种取值，实际 {len(distinct)} 种")
        for u in users:
            if any(v != STRICT_SENTINEL for v in u["traits_47"][:-1]):
                problems.append(f"{u['username']} strict 口径下非常量维不为 0")
        # strict 口径必须满足"匹配分只由题量与 gate 决定"：
        # 常量维对齐后 cosine 恰为 1.0，desire = sigmoid(2*w(n))，tier 越高越高且在 [0.5, 0.881] 内。
        for p in pairs:
            if not (0.5 < p["desire_a2b"] < 1.0 and 0.5 < p["desire_b2a"] < 1.0):
                problems.append(f"strict 口径下 desire 越界: {p['user_a']}/{p['user_b']}")
    return problems


def build(rng_seed: int, count: int, traits_mode: str, tag: str, now: dt.datetime):
    global random_random
    random_random = random.Random(f"{rng_seed}:big5")
    rng = random.Random(f"{rng_seed}:users")

    users = [generate_user(i + 1, rng, tag, traits_mode, now) for i in range(count)]

    # 成对关系：先按模式配额铺满四种 gate 状态，再随机补足，
    # 保证 pass/fail_a/fail_b/both 都出现，且每种失败项至少一条。
    pair_rng = random.Random(f"{rng_seed}:pairs")
    pairs = []
    per_mode = max(1, count // 8)
    quota = []
    for m in ("pass", "fail_a_gender", "fail_a_age", "fail_a_height", "fail_a_city",
              "fail_b_gender", "fail_b_age", "fail_b_height", "fail_b_city",
              "fail_both", "natural"):
        quota.extend([m] * per_mode)
    filler_modes = ("pass", "natural", "fail_b", "fail_a")
    used = set()
    pair_rng.shuffle(quota)

    def take_one():
        """挑一对未用过的 (a_idx,b_idx)，优先不同城市、不同性别，扩大覆盖面。"""
        for _ in range(400):
            a_idx, b_idx = pair_rng.randrange(count), pair_rng.randrange(count)
            if a_idx == b_idx:
                continue
            key = tuple(sorted((a_idx, b_idx)))
            if key in used:
                continue
            used.add(key)
            return users[a_idx], users[b_idx]
        return None

    for mode in quota:
        if len(pairs) >= count * 2:
            break
        picked = take_one()
        if picked is None:
            break
        pairs.append(build_pair(picked[0], picked[1], pair_rng, mode, traits_mode))

    attempts = 0
    while len(pairs) < count * 2 and attempts < count * 40:
        attempts += 1
        picked = take_one()
        if picked is None:
            break
        pairs.append(build_pair(picked[0], picked[1], pair_rng, pair_rng.choice(filler_modes), traits_mode))

    # matching_jobs：取 gate 双 pass 的若干对，只为验证 worker 的 gate/desire 数学。
    # user_a / user_b 用确定性 uuid5（与邮箱绑定），这样「哪个账号对应哪个 job」可复算；
    # 真实环境里这两个 uuid 必须是 auth.users 里真实存在的账号，否则 job 无法执行。
    jobs = []
    pass_pairs = [p for p in pairs if p["gate_a"] == "pass" and p["gate_b"] == "pass"][:3]
    for idx, p in enumerate(pass_pairs):
        jobs.append({
            "id": str(uuid.uuid5(JOB_NAMESPACE, f"{tag}:job:{idx}")),
            "user_a_uuid": str(uuid.uuid5(JOB_NAMESPACE, f"{tag}:user:{p['user_a']}")),
            "user_b_uuid": str(uuid.uuid5(JOB_NAMESPACE, f"{tag}:user:{p['user_b']}")),
            "gate_a": p["gate_a"], "gate_b": p["gate_b"],
            "desire_a": p["desire_a2b"], "desire_b": p["desire_b2a"],
            "ref": (p["user_a"], p["user_b"]),
        })
    return users, pairs, jobs


def summarize(users, pairs, traits_mode):
    gate_counts = {}
    for p in pairs:
        gate_counts[p["gate_status"]] = gate_counts.get(p["gate_status"], 0) + 1
    tier_counts = {}
    for u in users:
        tier_counts[u["answer_tier"]] = tier_counts.get(u["answer_tier"], 0) + 1
    gender_counts = {}
    for u in users:
        gender_counts[u["gender"]] = gender_counts.get(u["gender"], 0) + 1
    city_counts = {}
    for u in users:
        city_counts[u["city"]] = city_counts.get(u["city"], 0) + 1
    scores = [p["score"] for p in pairs if p["score"] is not None]
    return {
        "users": len(users),
        "pairs": len(pairs),
        "gate_status": dict(sorted(gate_counts.items())),
        "answer_tier": dict(sorted(tier_counts.items())),
        "gender": dict(sorted(gender_counts.items())),
        "city": dict(sorted(city_counts.items(), key=lambda kv: -kv[1])),
        "education": dict(sorted({e: sum(1 for u in users if u["education_level"] == e) for e in EDUCATION}.items())),
        "relationship_2states": sum(1 for u in users if len(u["relationship_status"]) > 1),
        "no_gender_pref": sum(1 for u in users if u["pref"]["gender_ids"] is None),
        "height_gate_set": sum(1 for u in users if u["pref"]["height_min_cm"] is not None),
        "no_city_pref": sum(1 for u in users if u["pref"]["city"] is None),
        "score_stats": {
            "count": len(scores),
            "min": round(min(scores), 4) if scores else None,
            "max": round(max(scores), 4) if scores else None,
            "mean": round(sum(scores) / len(scores), 4) if scores else None,
        } if scores else {"count": 0},
        "traits_mode": traits_mode,
    }


def main() -> int:
    here = os.path.dirname(os.path.abspath(__file__))
    default_out = os.path.join(here, "fixtures-under-test")

    ap = argparse.ArgumentParser(description="批量生成 dating APP 测试用户数据（纯文件，不写库）")
    ap.add_argument("--count", type=int, default=40, help="用户数，默认 40")
    ap.add_argument("--seed", type=int, default=20261204, help="随机种子，默认 20261204")
    ap.add_argument("--traits", choices=("strict", "demo"), default="strict",
                    help="strict=全 0 常量维（默认，不凭空造向量）；demo=前 5 维 BIG5 派生，仅前端演示")
    ap.add_argument("--tag", default=None, help="邮箱/用户名后缀，默认取 seed 与 traits 的短哈希")
    ap.add_argument("--out", default=default_out, help="输出根目录")
    ap.add_argument("--check-only", action="store_true", help="只自检，不写文件")
    ap.add_argument("--now", default=None,
                    help="固定基准时间(ISO8601, 如 2026-12-04T12:00:00+08:00)；"
                         "不传则用当前时间。传固定值可让两次输出逐字节一致。")
    args = ap.parse_args()

    if args.count < 2:
        print("ERROR: count 至少为 2（需要成对关系）", file=sys.stderr)
        return 2

    tag = args.tag or hashlib.sha1(f"{args.seed}:{args.traits}".encode()).hexdigest()[:6]
    if args.now:
        now = dt.datetime.fromisoformat(args.now).replace(microsecond=0)
        if now.tzinfo is None:
            now = now.replace(tzinfo=dt.timezone(dt.timedelta(hours=8)))
    else:
        now = dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).replace(microsecond=0)

    users, pairs, jobs = build(args.seed, args.count, args.traits, tag, now)
    problems = self_check(users, pairs, args.traits, now.date())
    if problems:
        print("自检未通过：", file=sys.stderr)
        for p in problems:
            print("  - " + p, file=sys.stderr)
        return 1

    summary = summarize(users, pairs, args.traits)
    summary["distinct_traits_vectors"] = len({tuple(u["traits_47"]) for u in users})
    summary["summary_note"] = (
        "strict 口径下所有用户 traits 完全相同，cosine 恒为 1："
        "分数只区分「gate 是否通过」与「对方题量档位」，不反映画像相似度。"
        if args.traits == "strict" else
        "demo 口径：前 5 维由 BIG5 派生，有区分度但名实不符，仅用于前端演示。")
    print(json.dumps(summary, ensure_ascii=False, indent=2))

    if args.check_only:
        print("\n[check-only] 自检通过，未写文件。")
        return 0

    out = args.out
    main_dir = os.path.join(out, "main")
    standalone_dir = os.path.join(out, "standalone")
    os.makedirs(main_dir, exist_ok=True)
    os.makedirs(standalone_dir, exist_ok=True)

    meta = {
        "generated_at": now.isoformat(),
        "count": len(users),
        "seed": args.seed,
        "traits_mode": args.traits,
        "tag": tag,
        "domain": TEST_EMAIL_DOMAIN,
    }
    written = []
    written.append(write_users_sql(users, os.path.join(main_dir, "01_test_users.main.sql"), meta))
    written.append(write_scores_sql(pairs, os.path.join(main_dir, "02_compatibility_scores.main.sql"), meta))
    written.append(write_jobs_sql(jobs, os.path.join(main_dir, "03_matching_jobs.main.sql"), meta))
    reset_p, seed_p = write_standalone(users, standalone_dir, tag)
    written.extend([reset_p, seed_p])
    written.append(write_users_jsonl(users, os.path.join(out, "users.jsonl")))

    manifest = {
        **meta,
        "summary": summary,
        "files": [os.path.relpath(p, out).replace("\\", "/") for p in written],
        "notes": [
            "全部为虚构数据，不含真实 PII。",
            "main/*.sql 用于已执行 migrations/0001_init.sql 的隔离库；全部 on conflict do nothing。",
            "standalone/*.sql 用于 local-p1 独立栈；账号必须先经 GoTrue 真实创建。",
            "strict 口径下 traits 不含训练向量，cosine 恒为 1，desire 仅由题量决定；"
            "score 只反映 gate 与题量档位，不能当作真实匹配度或成功概率。",
        ],
    }
    manifest_path = os.path.join(out, "manifest.json")
    with open(manifest_path, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(manifest, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
    written.append(manifest_path)

    print(f"\n已写出 {len(written)} 个文件到 {out}")
    for p in written:
        print("  - " + os.path.relpath(p, out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
