import { URLs } from '../../../constants/urls'
import { BING_APP_USER_AGENT } from '../../../constants/userAgents'
import type { HttpRequestConfig } from '../../../util/Http'
import { randomBytes } from 'crypto'
import { BaseActivity } from '../BaseActivity'
import { readingOffer, readWithRetry } from '../../TaskPolicy'

export class ReadToEarn extends BaseActivity {
    public async doReadToEarn() {
        if (!this.bot.accessToken) {
            this.bot.logger.warn(
                this.bot.isMobile,
                'READ-TO-EARN',
                'Skipping: App access token not available, this activity requires it!'
            )
            return
        }

        const delayMin = this.bot.config.searchSettings.readDelay.min
        const delayMax = this.bot.config.searchSettings.readDelay.max
        const readApp = () =>
            readWithRetry(
                () => this.bot.browser.func.getAppDashboardData(),
                ms => this.bot.utils.wait(ms)
            )

        try {
            let app = await readApp()
            const offer = readingOffer(app)
            const startBalance = Number.isFinite(app.response.balance) ? app.response.balance : undefined
            this.bot.logger.info(
                this.bot.isMobile,
                'READ-TO-EARN',
                `Starting Read to Earn | geo=${this.bot.userData.geoLocale} | delayRange=${delayMin}-${delayMax} | appBalance=${startBalance ?? 'unknown'}`
            )
            if (!offer) {
                this.bot.logger.info(
                    this.bot.isMobile,
                    'READ-TO-EARN',
                    'No eligible reading activity returned for this account'
                )
                return
            }
            const jsonData = {
                amount: 1,
                id: '1',
                type: 101,
                attributes: {
                    offerid: offer.id
                },
                country: this.bot.userData.geoLocale
            }

            const articleCount = Math.min(30, offer.remaining)
            let totalGained = 0
            let articlesRead = 0
            let oldBalance = startBalance

            for (let i = 0; i < articleCount; ++i) {
                const beforeRemaining = readingOffer(app)?.remaining
                jsonData.id = randomBytes(64).toString('hex')

                this.bot.logger.debug(
                    this.bot.isMobile,
                    'READ-TO-EARN',
                    `Submitting Read to Earn activity | article=${i + 1}/${articleCount} | id=${jsonData.id} | country=${jsonData.country}`
                )

                const request: HttpRequestConfig = {
                    url: URLs.platform.activities,
                    method: 'POST',
                    retries: this.bot.config.tasksOnly ? 0 : undefined,
                    headers: {
                        Authorization: `Bearer ${this.bot.accessToken}`,
                        'User-Agent': BING_APP_USER_AGENT,
                        'Content-Type': 'application/json',
                        'X-Rewards-Country': this.bot.userData.geoLocale,
                        'X-Rewards-Language': this.bot.userData.langCode,
                        'X-Rewards-ismobile': 'true'
                    },
                    data: JSON.stringify(jsonData)
                }

                const response = await this.bot.http.request<{ code?: number; response?: { balance?: number } }>(
                    request
                )

                this.bot.logger.debug(
                    this.bot.isMobile,
                    'READ-TO-EARN',
                    `Received Read to Earn response | article=${i + 1}/${articleCount} | status=${response?.status ?? 'unknown'}`
                )

                if (
                    response.status < 200 ||
                    response.status >= 300 ||
                    (response.data.code !== undefined && response.data.code !== 0)
                ) {
                    this.bot.logger.warn(
                        this.bot.isMobile,
                        'READ-TO-EARN',
                        'Reading submission rejected; stopping without replay'
                    )
                    break
                }
                const balance = response.data.response?.balance
                const newBalance = typeof balance === 'number' && Number.isFinite(balance) ? balance : undefined
                const gainedPoints =
                    newBalance !== undefined && oldBalance !== undefined ? newBalance - oldBalance : undefined
                if (newBalance !== undefined) oldBalance = newBalance
                if (gainedPoints !== undefined && gainedPoints > 0) totalGained += gainedPoints

                // A balance can lag or decrease. Recheck this offer's progress before deciding to stop.
                let pending
                let advanced = false
                for (let poll = 0; poll < 3; poll++) {
                    if (poll > 0) await this.bot.utils.wait(1000 * poll)
                    app = await readApp()
                    const current = app.response.promotions.find(item => item.attributes.offerid === offer.id)
                    const complete =
                        current?.attributes.complete?.toLowerCase() === 'true' ||
                        (!!current && Number(current.attributes.pointprogress) >= Number(current.attributes.pointmax))
                    pending = readingOffer(app)
                    advanced =
                        complete ||
                        (pending?.id === offer.id &&
                            beforeRemaining !== undefined &&
                            pending.remaining < beforeRemaining)
                    if (advanced) break
                }
                if (!advanced) {
                    this.bot.logger.warn(
                        this.bot.isMobile,
                        'READ-TO-EARN',
                        'Reading progress unconfirmed after bounded checks; stopping without replay'
                    )
                    break
                }
                articlesRead++
                this.bot.logger.info(
                    this.bot.isMobile,
                    'READ-TO-EARN',
                    `Read article ${i + 1}/${articleCount} | status=${response.status} | pointsGained=${gainedPoints ?? 'unknown'} | appBalance=${newBalance ?? 'unknown'} | progressConfirmed=true`,
                    'green'
                )
                if (!pending || pending.id !== offer.id) break

                if (i < articleCount - 1) {
                    await this.bot.utils.wait(this.bot.utils.randomDelay(delayMin, delayMax))
                }
            }

            const finalBalance = oldBalance

            this.bot.logger.info(
                this.bot.isMobile,
                'READ-TO-EARN',
                `Completed Read to Earn | articlesRead=${articlesRead} | pointsGained=${totalGained} | previousBalance=${startBalance} | currentBalance=${finalBalance}`
            )
        } catch (error) {
            this.bot.logger.error(
                this.bot.isMobile,
                'READ-TO-EARN',
                `Error during Read to Earn | message=${error instanceof Error ? error.message : String(error)}`
            )
        }
    }
}
